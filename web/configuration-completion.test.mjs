import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { escapeHTML } from './ui.js';
import { browser } from './coverage-dom-fixture.test.mjs';
import { readOwnPointer, resolveOwnPointerParent } from './local/configuration.js';

test('configuration pointers read only their own JSON fields and decode escaped names', () => {
  const document = { '': 'empty key', display: { 'name/~': [17], unset: null } };
  assert.equal(readOwnPointer(document, ''), document);
  assert.equal(readOwnPointer(document, '/'), 'empty key');
  assert.equal(readOwnPointer(document, '/display/name~1~0/0'), 17);
  assert.equal(readOwnPointer(document, '/display/unset'), null);
  assert.equal(readOwnPointer(document, '/display/unknown'), undefined);
  assert.equal(readOwnPointer(document, '/missing/child'), undefined);
  assert.equal(readOwnPointer(document, '/display/toString'), undefined);
});

test('a configuration edit requires an own object parent and retains its decoded key', () => {
  const document = { 'display/name': { '~units': [17], unset: null, label: 'caption' } };
  const display = document['display/name'];
  assert.deepEqual(resolveOwnPointerParent(document, '/display~1name/new'), {
    parts: ['display/name'],
    key: 'new',
    target: display,
  });
  assert.deepEqual(resolveOwnPointerParent(document, '/display~1name/~0units/0'), {
    parts: ['display/name', '~units'],
    key: '0',
    target: display['~units'],
  });
  assert.deepEqual(resolveOwnPointerParent(document, '/'), {
    parts: [],
    key: '',
    target: document,
  });
  for (const pointer of ['', '/missing/child', '/display~1name/unset/child', '/display~1name/label/child', '/__proto__/child']) {
    assert.throws(() => resolveOwnPointerParent(document, pointer), /no longer an own object path/);
  }
});

let sequence = 0;
async function editor(t, policy, schema, { savedDraft } = {}) {
  const x = browser(t, { hash: '#/configuration' }); const changed = [], exports = []; let saves = 0;
  schema ||= JSON.parse(await readFile(new URL('./local/policy-schema.json', import.meta.url)));
  policy ||= JSON.parse(await readFile(new URL('./local/linux-example.json', import.meta.url)));
  globalThis.fetch = async path => { if (path === '/local/policy-schema.json') return { ok: true, json: async () => schema }; if (path === '/local/linux-example.json') return { ok: true, text: async () => JSON.stringify(policy) }; throw Error('Unexpected owned fixture request'); };
  const { configuration } = await import(`./local/configuration.js?owned-editor=${++sequence}`); const state = { policy: structuredClone(policy) }; const root = x.document.querySelector('#app');
  if (savedDraft) state.nativeEditor = structuredClone(savedDraft);
  await configuration(root, state, { changed: value => changed.push(value), save: () => saves++, exportJSON: (value, filename) => exports.push({ value: structuredClone(value), filename }) });
  async function action(name, attributes = {}) { const button = [...root.querySelectorAll('[data-cfg]')].find(node => node.dataset.cfg === name && Object.entries(attributes).every(([key, value]) => node.dataset[key] === value)); assert.ok(button, 'actual rendered action ' + name + JSON.stringify(attributes)); await root.onclick({ target: button, preventDefault() {} }); }
  function input(selector, value) { const control = root.querySelector(selector); assert.ok(control, 'actual rendered control ' + selector); control.value = value; control.onchange({ target: control }); }
  const proposal = () => JSON.parse(root.querySelectorAll('.cfg-diff pre')[1].textContent);
  return { ...x, root, state, changed, exports, saves: () => saves, action, input, proposal };
}

test('complete editor actually creates supported fields/map/array values, changes types and retains unknown siblings', async t => {
  const schema = { type: 'object', properties: { sources: { type: 'object', additionalProperties: { type: 'object', properties: { type: { enum: ['json', 'sops', 'vault', 'gcp', 'custom'] }, token: { type: 'string' }, flag: { type: 'boolean' }, count: { type: 'integer', minimum: 2 }, fixed: { const: 'bound' }, list: { type: 'array', items: { type: 'number' } }, arbitrary: {} }, additionalProperties: false } }, grants: { type: 'array', items: { type: 'object', properties: { workload: { type: 'string' } } } }, repository: { type: 'object' } } };
  const x = await editor(t, { sources: { own: { type: 'json', token: 'OWNED_MASK', unsupported: 'preserved', list: [1, 2], arbitrary: null } }, 'unknown<root>': { retained: true } }, schema);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/own/token"][data-type]').type, 'password'); assert.match(x.root.textContent, /Unsupported field preserved/);
  x.input('[data-add-select="/sources/own"]', 'flag'); assert.equal(x.proposal().sources.own.flag, false); x.input('[data-pointer="/sources/own/flag"][data-type]', 'true'); assert.equal(x.proposal().sources.own.flag, true);
  x.input('[data-add-select="/sources/own"]', 'count'); assert.equal(x.proposal().sources.own.count, 2); x.input('[data-add-select="/sources/own"]', 'fixed'); assert.equal(x.proposal().sources.own.fixed, 'bound');
  await x.action('replace-null', { pointer: '/sources/own/arbitrary' }); assert.equal(x.proposal().sources.own.arbitrary, '');
  for (const [type, value] of [['object', {}], ['array', []], ['boolean', false], ['number', 0], ['null', null], ['string', '']]) { x.input('[data-change-type="/sources/own/arbitrary"]', type); assert.deepEqual(x.proposal().sources.own.arbitrary, value); }
  await x.action('append', { pointer: '/sources/own/list' }); assert.deepEqual(x.proposal().sources.own.list, [1, 2, 0]); await x.action('move-up', { pointer: '/sources/own/list/2' }); assert.deepEqual(x.proposal().sources.own.list, [1, 0, 2]); await x.action('move-down', { pointer: '/sources/own/list/0' }); assert.deepEqual(x.proposal().sources.own.list, [0, 1, 2]);
  await x.action('map-add', { pointer: '/sources' }); let form = x.root.querySelector('#cfg-dialog-form'); form.querySelector('[name="key"]').value = 'own'; await form.onsubmit({ target: form, preventDefault() {} }); assert.match(x.root.querySelector('#cfg-dialog-error').textContent, /already exists/);
  form.querySelector('[name="key"]').value = 'second'; await form.onsubmit({ target: form, preventDefault() {} }); assert.deepEqual(x.proposal().sources.second, {});
  await x.action('section', { section: 'repository' }); await x.action('add-root', { section: 'repository' }); assert.deepEqual(x.proposal().repository, {});
  await x.action('section', { section: 'unknown<root>' }); assert.equal(x.root.querySelector('script'), null); assert.match(x.root.textContent, /unknown<root>/);
});

test('editor controls preserve invalid numbers across move/remove/undo and block save/export without coercion', async t => {
  const x = await editor(t, { sources: { own: { values: [1, 2] } } }, { properties: { sources: { additionalProperties: { properties: { values: { type: 'array', items: { type: 'number' } } } } } } });
  x.input('[data-pointer="/sources/own/values/0"][data-type]', '-'); await x.action('move-down', { pointer: '/sources/own/values/0' }); assert.equal(x.root.querySelector('[data-pointer="/sources/own/values/1"][data-type]').value, '-');
  await x.action('remove', { pointer: '/sources/own/values/0' }); await x.action('undo-remove'); assert.equal(x.root.querySelector('[data-pointer="/sources/own/values/1"][data-type]').value, '-');
  await x.action('save'); await x.action('export'); assert.equal(x.saves(), 0); assert.equal(x.exports.length, 0);
  x.input('[data-pointer="/sources/own/values/1"][data-type]', '3'); await x.action('save'); assert.equal(x.saves(), 1); assert.deepEqual(x.state.policy.sources.own.values, [2, 3]);
  await x.action('export'); assert.equal(x.exports[0].filename, 'cq-local-configuration.json'); await x.action('coverage'); assert.equal(x.exports[1].value.runtimeQualification, false);
});

test('reachable optional configuration actions retain a local proposal through add, reorder, import and export', async t => {
  const schema = { type: 'object', properties: {
    sources: { type: 'object', additionalProperties: { type: 'object', properties: {
      type: { enum: ['json'] }, enabled: { type: 'boolean' }, values: { type: 'array', items: { type: 'number' } }, labels: { type: 'object', additionalProperties: { type: 'string' } },
    } } },
    repository: { type: 'object', properties: { enabled: { type: 'boolean' } } },
  } };
  const policy = { sources: { own: { type: 'json', values: [1], labels: {} } } };
  const x = await editor(t, policy, schema);

  await x.action('section', { section: 'repository' });
  assert.match(x.root.textContent, /Absent.*unchanged/i);
  await x.action('add-root', { section: 'repository' });
  assert.deepEqual(x.proposal().repository, {});
  await x.action('section', { section: 'sources' });
  x.input('[data-add-select="/sources/own"]', 'enabled');
  x.input('[data-pointer="/sources/own/enabled"][data-type]', 'true');
  await x.action('append', { pointer: '/sources/own/values' });
  await x.action('move-up', { pointer: '/sources/own/values/1' });
  assert.deepEqual(x.proposal().sources.own.values, [0, 1]);
  await x.action('map-add', { pointer: '/sources/own/labels' });
  let form = x.root.querySelector('#cfg-dialog-form');
  form.querySelector('[name="key"]').value = 'primary';
  await form.onsubmit({ target: form, preventDefault() {} });
  assert.equal(x.proposal().sources.own.labels.primary, '');
  await x.action('validate');
  await x.action('save');
  assert.equal(x.saves(), 1);
  await x.action('export');
  assert.deepEqual(x.exports.at(-1).value, x.proposal());

  await x.action('import');
  await x.action('close');
  await x.action('import');
  form = x.root.querySelector('#cfg-dialog-form');
  form.querySelector('textarea').value = JSON.stringify({ sources: { imported: { type: 'json' } } });
  await form.onsubmit({ target: form, preventDefault() {} });
  assert.deepEqual(x.state.nativeEditor.document, { sources: { imported: { type: 'json' } } });
});

test('editor import validates roots/duplicates, refuses dirty replacement, and catches rejected file reads without revealing text', async t => {
  const x = await editor(t); const original = structuredClone(x.state.policy); await x.action('import'); let form = x.root.querySelector('#cfg-dialog-form');
  for (const text of ['null', '[]', '{"version":1,"version":2}', '{']) { form.querySelector('textarea').value = text; await form.onsubmit({ target: form, preventDefault() {} }); assert.ok(x.root.querySelector('#cfg-dialog-error').textContent); assert.deepEqual(x.state.policy, original); }
  let file = x.root.querySelector('#cfg-import-file'); await file.onchange({ target: { files: [] } }); await file.onchange({ target: { files: [{ size: 1048577 }] } }); assert.match(x.root.querySelector('#cfg-dialog-error').textContent, /Maximum/);
  form.querySelector('textarea').value = 'OWNED_DRAFT'; await file.onchange({ target: { files: [{ size: 1, text: async () => { throw Error('PRIVATE_FILE_DATA'); } }] } }); assert.equal(form.querySelector('textarea').value, 'OWNED_DRAFT'); assert.match(x.root.querySelector('#cfg-dialog-error').textContent, /could not be read/); assert.ok(!x.root.textContent.includes('PRIVATE_FILE_DATA'));
  let resolveOld; const older = file.onchange({ target: { files: [{ size: 1, text: () => new Promise(resolve => { resolveOld = resolve; }) }] } });
  await file.onchange({ target: { files: [{ size: 2, text: async () => '{"unsupported":null}' }] } }); resolveOld('STALE_JSON'); await older; assert.equal(form.querySelector('textarea').value, '{"unsupported":null}'); await form.onsubmit({ target: form, preventDefault() {} }); assert.deepEqual(x.state.nativeEditor.document, { unsupported: null }); assert.deepEqual(x.state.policy, original);
  await x.action('save'); assert.match(x.root.textContent, /INVALID draft/); await x.action('discard'); assert.deepEqual(x.state.nativeEditor.document, { unsupported: null });
  await x.action('load-policy'); assert.deepEqual(x.state.nativeEditor.document, original); await x.action('section', { section: 'observability' });
  const input = x.root.querySelector('[data-pointer="/observability/service_name"][data-type]'); input.value = 'owned-change'; input.onchange({ target: input });
  for (const action of ['load-policy', 'load-linux', 'import']) { await x.action(action); assert.match(x.root.querySelector('.cfg-message').textContent, /Save or discard/); }
  const event = { target: x.root.querySelector('a[href]'), preventDefault() { this.prevented = true; } }; await x.root.onclick(event); assert.equal(event.prevented, true);
  await x.action('discard'); await x.action('load-linux'); assert.match(x.root.textContent, /Imported locally/);
});

test('editor search/details/more actions keep focus and absent/imported states explicit', async t => {
  const x = await editor(t); const details = x.root.querySelector('details[data-path]'); details.open = false; details.ontoggle(); details.open = true; details.ontoggle();
  let search = x.root.querySelector('#cfg-search'); search.value = 'nonmatching-owned-path'; search.oninput({ target: search }); assert.equal(x.document.activeElement, x.root.querySelector('#cfg-search')); assert.equal(x.root.querySelectorAll('.cfg-field').length, 0);
  search = x.root.querySelector('#cfg-search'); search.value = ''; search.oninput({ target: search });
  const more = x.root.querySelector('.cfg-more'); more.open = true; more.ontoggle(); more.onkeydown({ key: 'Escape', preventDefault() {} }); assert.equal(more.open, false); assert.equal(x.document.activeElement, more.querySelector('summary'));
  await x.action('validate'); assert.match(x.root.textContent, /Checked locally/); assert.equal(x.sources.length, 0);
});

test('a retained proposal stays separate until the operator explicitly loads the saved policy', async t => {
  const original = { sources: { own: { path: 'original.json' } } };
  const proposal = { sources: { own: { path: 'proposed.json' } } };
  const policy = { sources: { own: { path: 'accepted.json' } } };
  const schema = { properties: { sources: { additionalProperties: {
    properties: { path: { type: 'string' } },
  } } } };
  const x = await editor(t, policy, schema, { savedDraft: { original, document: proposal } });
  assert.deepEqual(JSON.parse(x.root.querySelectorAll('.cfg-diff pre')[0].textContent), original);
  assert.deepEqual(x.proposal(), proposal);
  assert.deepEqual(x.state.policy, policy);
  assert.match(x.root.querySelector('.cfg-message').textContent, /Editing a retained document/);
  assert.equal(x.saves(), 0);

  await x.action('load-policy');
  assert.deepEqual(x.state.nativeEditor, { original: policy, document: policy });
  assert.deepEqual(x.proposal(), policy);
  assert.equal(x.saves(), 1);
});

test('declared choices allow repairing dangling source, workload and authority references', async t => {
  const policy = JSON.parse(await readFile(new URL('./local/linux-example.json', import.meta.url)));
  const cases = [
    { section: 'workloads', pointer: '/workloads/reference-api/bindings/0/source', missing: 'missing-source', value: 'service-sops' },
    { section: 'grants', pointer: '/grants/0/workload', missing: 'missing-workload', value: 'reference-api' },
    { section: 'grants', pointer: '/grants/0/authority', missing: 'missing-authority', value: 'workforce' },
  ];
  policy.workloads['reference-api'].bindings[0].source = cases[0].missing;
  policy.grants[0].workload = cases[1].missing;
  policy.grants[0].authority = cases[2].missing;
  const x = await editor(t, policy);

  for (const { section, pointer, missing, value } of cases) {
    await x.action('section', { section });
    const selector = `select[data-pointer="${pointer}"]`;
    const control = x.root.querySelector(selector);
    assert.equal(control.value, missing);
    assert.deepEqual(control.options.map(option => [option.value, option.textContent]), [
      [missing, `Unsupported/unknown: ${missing}`], [value, value],
    ]);
    x.input(selector, value);
  }
  await x.action('validate');
  assert.match(x.root.querySelector('.cfg-message').textContent, /schema and references passed/);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
  await x.action('save');
  assert.equal(x.saves(), 1);
  assert.equal(x.state.policy.workloads['reference-api'].bindings[0].source, 'service-sops');
  assert.equal(x.state.policy.grants[0].workload, 'reference-api');
  assert.equal(x.state.policy.grants[0].authority, 'workforce');
});

test('missing reference collections retain unresolved labels without inventing choices', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const schema = JSON.parse(await readFile(new URL('./local/policy-schema.json', import.meta.url)));
  const requests = [];
  globalThis.fetch = async path => {
    requests.push(path);
    assert.equal(path, '/local/policy-schema.json');
    return { ok: true, json: async () => schema };
  };
  const effects = [];
  const hooks = {
    changed: () => effects.push('edit'),
    save: () => effects.push('save'),
    exportJSON: () => effects.push('export'),
  };
  const { configuration } = await import(`./local/configuration.js?absent-reference-choices=${++sequence}`);
  const cases = [
    {
      section: 'workloads',
      omitted: { workloads: { preview: { bindings: [{ name: 'DISPLAY_LABEL', source: 'unlisted-source' }] } } },
      targets: { sources: { 'available-source': {} } },
      references: [['/workloads/preview/bindings/0/source', 'unlisted-source', 'available-source']],
    },
    {
      section: 'grants',
      omitted: { grants: [{ workload: 'unlisted-workload', authority: 'unlisted-authority' }], mcp: {} },
      targets: { workloads: { 'available-workload': {} }, mcp: { authorities: { 'available-authority': {} } } },
      references: [
        ['/grants/0/workload', 'unlisted-workload', 'available-workload'],
        ['/grants/0/authority', 'unlisted-authority', 'available-authority'],
      ],
    },
  ];
  for (const { section, omitted, targets, references } of cases) {
    for (const available of [true, false]) {
      const policy = available ? { ...omitted, ...targets } : omitted;
      const state = { policy: structuredClone(policy) };
      await configuration(root, state, hooks);
      const tab = root.querySelector(`[data-cfg="section"][data-section="${section}"]`);
      await root.onclick({ target: tab, preventDefault() {} });
      if (section === 'workloads') {
        const name = root.querySelector('input[data-pointer="/workloads/preview/bindings/0/name"]');
        assert.equal(name.value, 'DISPLAY_LABEL');
        assert.equal(name.type, 'text');
      }
      for (const [pointer, label, choice] of references) {
        const control = root.querySelector(`select[data-pointer="${pointer}"]`);
        assert.equal(control.getAttribute('aria-label'), pointer);
        assert.equal(control.value, label);
        const expected = [[label, `Unsupported/unknown: ${label}`]];
        if (available) expected.push([choice, choice]);
        assert.deepEqual(control.options.map(option => [option.value, option.textContent]), expected);
      }
      assert.deepEqual(root.querySelectorAll('.cfg-diff pre').map(node => JSON.parse(node.textContent)), [policy, policy]);
      assert.deepEqual(state, { policy });
    }
  }
  assert.deepEqual(requests, ['/local/policy-schema.json']);
  assert.deepEqual(effects, []);
  assert.deepEqual(x.writes, []);
});

test('schema and bundled-example failures stay local, fixed and nonactivating', async t => {
  const x = browser(t, { hash: '#/configuration' }); globalThis.fetch = async () => ({ ok: false }); const module = await import(`./local/configuration.js?unavailable=${++sequence}`);
  await module.configuration(x.document.querySelector('#app'), { policy: {} }, {}); assert.match(x.document.querySelector('#app').textContent, /Schema unavailable/);
  await assert.rejects(module.fetchExampleDocument(async () => ({ ok: false })), /unavailable/); assert.equal(await module.fetchExampleDocument(async () => ({ ok: true, text: async () => 'owned' })), 'owned');
  const messages = []; await module.performConfigurationAction(async () => { throw Error('PRIVATE_FILE_DATA'); }, text => messages.push(text)); assert.equal(messages.length, 1); assert.ok(!messages[0].includes('PRIVATE')); assert.match(messages[0], /no native operation/);
});

test('an unavailable complete-editor schema offers a recovery step and leaves the saved draft intact', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const policy = { sources: { accepted: { type: 'json' } } };
  const draft = { original: policy, document: { sources: { proposed: { type: 'json' } } } };
  const state = { policy: structuredClone(policy), nativeEditor: structuredClone(draft) };
  globalThis.fetch = async () => { throw new Error('SYNTHETIC_RESPONSE_DETAIL'); };
  const { configuration } = await import(`./local/configuration.js?schema-feedback=${++sequence}`);

  await configuration(root, state, {
    changed: () => assert.fail('mount must not edit the draft'),
    save: () => assert.fail('mount must not save'),
  });

  assert.equal(root.querySelector('h1').textContent, 'Schema unavailable');
  assert.match(root.textContent, /Reload the page to try again/);
  assert.doesNotMatch(root.textContent, /SYNTHETIC_RESPONSE_DETAIL/);
  assert.equal(root.querySelector('a[href="#/workbench"]').textContent, 'Back to workbench');
  assert.deepEqual(state.nativeEditor, draft);
  assert.deepEqual(state.policy, policy);
});

test('a delayed bundled example cannot replace a newer edit or a saved draft', async t => {
  const policy = { sources: { own: { location: 'original' } } };
  const schema = { properties: { sources: { additionalProperties: {
    properties: { location: { type: 'string' } },
  } } } };
  const x = await editor(t, policy, schema);
  const example = JSON.stringify({ sources: { different: { location: 'example' } } });
  const pending = [];
  globalThis.fetch = path => new Promise(resolve => {
    assert.equal(path, '/local/linux-example.json');
    pending.push(() => resolve({ ok: true, text: async () => example }));
  });
  const first = x.action('load-linux');
  x.input('[data-pointer="/sources/own/location"][data-type]', 'new-edit');
  pending.shift()();
  await first;
  assert.equal(x.proposal().sources.own.location, 'new-edit');
  assert.equal(x.saves(), 0);

  await x.action('save');
  const second = x.action('load-linux');
  await x.action('load-policy');
  const saves = x.saves();
  pending.shift()();
  await second;
  assert.equal(x.proposal().sources.own.location, 'new-edit');
  assert.deepEqual(x.state.nativeEditor.document, x.state.policy);
  assert.equal(x.saves(), saves);
});

test('the editor ignores an unavailable superseded example and recovers from a current failure', async t => {
  const x = await editor(t);
  const pending = [];
  globalThis.fetch = path => new Promise((resolve, reject) => {
    assert.equal(path, '/local/linux-example.json');
    pending.push({ resolve, reject });
  });
  const older = x.action('load-linux');
  const newer = x.action('load-linux');
  pending[1].resolve({ ok: true, text: async () => '{"version":1,"owned":"winner"}' });
  await newer;
  pending[0].reject(new Error('OWNED_STALE_FAILURE'));
  await older;
  assert.equal(x.proposal().owned, 'winner');
  assert.match(x.root.querySelector('.cfg-message').textContent, /Imported locally/);
  assert.equal(x.saves(), 1);

  const failing = x.action('load-linux');
  pending[2].reject(new Error('OWNED_CURRENT_FAILURE'));
  await failing;
  const notice = x.root.querySelector('.cfg-message');
  assert.match(notice.textContent, /local configuration action could not complete/);
  assert.doesNotMatch(notice.textContent, /OWNED_CURRENT_FAILURE/);
  assert.equal(x.proposal().owned, 'winner');
  assert.equal(x.saves(), 1);

  const retry = x.action('load-linux');
  pending[3].resolve({ ok: true, text: async () => '{"version":1,"owned":"recovered"}' });
  await retry;
  assert.equal(x.proposal().owned, 'recovered');
  assert.match(x.root.querySelector('.cfg-message').textContent, /Imported locally/);
  assert.equal(x.saves(), 2);

  const leaving = x.action('load-linux');
  x.location.hash = '#/workbench/configuration';
  pending[4].resolve({ ok: true, text: async () => '{"version":1,"owned":"after leaving"}' });
  await leaving;
  assert.equal(x.state.nativeEditor.document.owned, 'recovered');
  assert.equal(x.saves(), 2);
});

test('a pending example cannot dismiss a field dialog or remount an old editor', async t => {
  const x = await editor(t, { sources: { own: {} } }, { properties: {
    sources: { additionalProperties: { type: 'object' } },
  } });
  const pending = [];
  globalThis.fetch = path => new Promise(resolve => {
    assert.equal(path, '/local/linux-example.json');
    pending.push(() => resolve({ ok: true, text: async () => '{"sources":{"example":{}}}' }));
  });

  const dialogLoad = x.action('load-linux');
  await x.action('map-add', { pointer: '/sources' });
  const name = x.root.querySelector('#cfg-dialog-form [name="key"]');
  name.value = 'in-progress';
  pending.shift()();
  await dialogLoad;
  assert.ok(x.root.querySelector('#cfg-dialog-form [name="key"]') === name, 'the open entry dialog stays in place');
  assert.equal(name.value, 'in-progress');
  assert.equal(x.saves(), 0);
  await x.action('close');

  const formerView = x.action('load-linux');
  x.root.innerHTML = '<div class="configuration"><h1>Current editor instance</h1></div>';
  pending.shift()();
  await formerView;
  assert.equal(x.root.querySelector('h1').textContent, 'Current editor instance');
  assert.equal(x.saves(), 0);
});

test('a late schema failure leaves another route intact', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  let rejectSchema;
  globalThis.fetch = path => new Promise((_, reject) => {
    assert.equal(path, '/local/policy-schema.json');
    rejectSchema = reject;
  });
  const { configuration } = await import(`./local/configuration.js?leaving-schema=${++sequence}`);
  const mounting = configuration(root, { policy: {} }, {});
  x.location.hash = '#/workbench';
  root.innerHTML = '<main><h1>Current workbench</h1></main>';
  rejectSchema(new Error('Owned schema failure'));
  await mounting;
  assert.equal(root.querySelector('h1').textContent, 'Current workbench');
});

test('replaced configuration import dialogs never receive stale read completions or raw errors', async t => {
  const x = await editor(t); const before = structuredClone(x.state.policy);
  for (const fail of [false, true]) {
    await x.action('import'); const file = x.root.querySelector('#cfg-import-file'); let resolve, reject; const old = file.onchange({ target: { files: [{ size: 1, text: () => new Promise((a, b) => { resolve = a; reject = b; }) }] } });
    await x.action('close'); await x.action('import'); x.root.querySelector('#cfg-import-text').value = 'NEW_OWNED_DRAFT'; fail ? reject(Error('PRIVATE_STALE_FILE')) : resolve('STALE_JSON'); await old;
    assert.equal(x.root.querySelector('#cfg-import-text').value, 'NEW_OWNED_DRAFT'); assert.equal(x.root.querySelector('#cfg-dialog-error').textContent, ''); await x.action('close');
  }
  await x.action('import'); const file = x.root.querySelector('#cfg-import-file'); let reject; const old = file.onchange({ target: { files: [{ size: 1, text: () => new Promise((_, b) => { reject = b; }) }] } }); await file.onchange({ target: { files: [] } }); reject(Error('PRIVATE_CANCELLED_FILE')); await old; assert.equal(x.root.querySelector('#cfg-dialog-error').textContent, ''); assert.deepEqual(x.state.policy, before);
});

test('mobile section picker, missing-field search and enum entry chooser preserve proposal ownership', async t => {
  const schema = { type: 'object', properties: {
    sources: { type: 'object', propertyNames: { enum: ['own', 'alternate'] },
      additionalProperties: { type: 'object', properties: { missingOnly: { type: 'string' } } } },
    repository: { type: 'object', properties: { missingOnly: { type: 'string' } } },
  } };
  const policy = { sources: { own: {} } };
  const x = await editor(t, policy, schema);
  let picker = x.root.querySelector('#cfg-section-picker');
  picker.value = 'repository'; await picker.onchange({ target: picker });
  assert.match(x.root.querySelector('.cfg-section-head').textContent, /Repository/i);
  assert.match(x.root.querySelector('.cfg-absent').textContent, /absent/i);
  assert.deepEqual(x.proposal(), policy);
  await x.action('add-root', { section: 'repository' });
  const search = x.root.querySelector('#cfg-search');
  search.value = 'missingOnly'; search.oninput({ target: search });
  const add = x.root.querySelector('[data-add-select="/repository"]');
  assert.ok(add, 'search includes supported fields not yet present');
  assert.ok(add.querySelector('option[value="missingOnly"]'));
  const clear = x.root.querySelector('#cfg-search');
  clear.value = ''; clear.oninput({ target: clear });
  picker = x.root.querySelector('#cfg-section-picker');
  picker.value = 'sources'; await picker.onchange({ target: picker });
  await x.action('map-add', { pointer: '/sources' });
  const form = x.root.querySelector('#cfg-dialog-form');
  const choice = form.querySelector('select[name="key"]');
  assert.ok(choice, 'schema enumerates the entry identifiers rather than a free text control');
  assert.deepEqual([...choice.querySelectorAll('option')].map(option => option.textContent), ['own', 'alternate']);
  choice.value = 'alternate'; await form.onsubmit({ target: form, preventDefault() {} });
  assert.deepEqual(x.proposal(), { sources: { own: {}, alternate: {} }, repository: {} });
  assert.deepEqual(x.state.policy, policy, 'proposal does not activate saved policy');
  assert.equal(x.saves(), 0);
});

test('a late schema success renders only the current view on the same editor route', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const { configuration } = await import(`./local/configuration.js?duplicate-mount=${++sequence}`);
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const requests = [];
  globalThis.fetch = path => {
    requests.push(path);
    return response;
  };
  const hooks = {
    changed: () => assert.fail('loading must not modify a proposal'),
    save: () => assert.fail('loading must not save a proposal'),
  };
  const earlier = { policy: { sources: { previous: { description: 'Earlier draft' } } } };
  const current = { policy: { sources: { selected: { description: 'Current draft' } } } };
  const staleMount = configuration(root, earlier, hooks);
  const staleLoading = root.querySelector('[data-cfg-loading]');
  const activeMount = configuration(root, current, hooks);
  const activeLoading = root.querySelector('[data-cfg-loading]');
  assert.notEqual(activeLoading, staleLoading);
  assert.equal(staleLoading.isConnected, false);

  release({ ok: true, json: async () => ({ properties: { sources: { type: 'object' } } }) });
  await Promise.all([staleMount, activeMount]);

  assert.deepEqual(requests, ['/local/policy-schema.json']);
  assert.equal(root.querySelector('[data-cfg-loading]'), null);
  assert.equal(root.querySelector('input[data-pointer="/sources/selected/description"]').value, 'Current draft');
  assert.equal(root.querySelector('[data-pointer="/sources/previous/description"]'), null);
  assert.equal(root.querySelector('.cfg-header p').textContent.includes('Saved / unchanged'), true);

  const reopened = { ...current, nativeEditor: { original: current.policy,
    document: { sources: { retained: { description: 'Retained presentation' } } } } };
  const before = structuredClone(reopened);
  await configuration(root, reopened, hooks);
  assert.equal(root.querySelector('input[data-pointer="/sources/retained/description"]').value, 'Retained presentation');
  assert.equal(root.querySelector('[data-pointer="/sources/selected/description"]'), null);
  assert.deepEqual(JSON.parse(root.querySelectorAll('.cfg-diff pre')[0].textContent), current.policy);
  assert.deepEqual(requests, ['/local/policy-schema.json']);
  assert.deepEqual(reopened, before);
});

test('a failed current example request leaves the editor available with only local generic feedback', async t => {
  const policy = { sources: { selected: { description: 'Keep this proposal' } } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  const requests = [];
  globalThis.fetch = async path => {
    requests.push(path);
    return { ok: false, text: () => assert.fail('an unsuccessful response must not be read') };
  };

  await x.action('load-linux');

  assert.deepEqual(requests, ['/local/linux-example.json']);
  assert.match(x.root.querySelector('.cfg-message').textContent, /local configuration action could not complete/);
  assert.doesNotMatch(x.root.textContent, /bundled example is unavailable/i);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);

  // Even a successful download can contain the wrong document shape.
  const example = { sources: { selected: { description: 'Example layout' } } };
  const responses = ['[]', JSON.stringify(example)];
  globalThis.fetch = async path => {
    requests.push(path);
    return { ok: true, text: async () => responses.shift() };
  };
  await x.action('load-linux');
  assert.match(x.root.querySelector('.cfg-message').textContent, /local configuration action could not complete/);
  assert.deepEqual(x.proposal(), policy);
  assert.equal(x.saves(), 0);
  await x.action('load-linux');
  assert.deepEqual(x.proposal(), example);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 1);
  assert.deepEqual(requests, Array(3).fill('/local/linux-example.json'));
});

test('search keeps matching controls, restores the caret, and never materializes document fields', async t => {
  const policy = { sources: { selected: { accent: 'amber', caption: 'Another value' } } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  const search = value => {
    const previous = x.root.querySelector('#cfg-search');
    previous.value = value;
    previous.oninput({ target: previous });
    const mounted = x.root.querySelector('#cfg-search');
    assert.equal(x.document.activeElement, mounted);
    assert.equal(mounted.selectionStart, value.length);
    assert.equal(mounted.selectionEnd, value.length);
  };

  search('ACCENT');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/selected/accent"]').value, 'amber');
  assert.equal(x.root.querySelector('[data-pointer="/sources/selected/caption"]'), null);
  search('');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/selected/caption"]').value, 'Another value');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
});

test('filtered display distinguishes explicit null from escaped text and an empty string', async t => {
  const caption = 'Ink & <paper> "sample"';
  const policy = { sources: { preview: { optionalCaption: null, chosenCaption: caption, emptyCaption: '' } } };
  const schema = { properties: { sources: { properties: { preview: { properties: {
    optionalCaption: { type: 'string' }, chosenCaption: { type: 'string' }, emptyCaption: { type: 'string' },
  } } } } } };
  const x = await editor(t, policy, schema);
  const path = '/sources/preview';
  const input = name => x.root.querySelector(`input[data-pointer="${path}/${name}"]`);
  const replaceNull = () => x.root.querySelectorAll(`button[data-cfg="replace-null"][data-pointer="${path}/optionalCaption"]`);
  const search = value => {
    const control = x.root.querySelector('#cfg-search');
    control.value = value;
    control.oninput({ target: control });
  };

  assert.equal(escapeHTML(null), '');
  assert.equal(escapeHTML(undefined), '');
  assert.equal(escapeHTML(caption), 'Ink &amp; &lt;paper&gt; &quot;sample&quot;');
  assert.equal(input('chosenCaption').value, caption);
  assert.equal(input('emptyCaption').value, '');

  search('OPTIONALCAPTION');
  assert.equal(input('chosenCaption'), null);
  assert.equal(input('emptyCaption'), null);
  assert.equal(replaceNull().length, 1);
  assert.equal(replaceNull()[0].textContent, 'Replace null');
  assert.match(replaceNull()[0].closest('.cfg-field').textContent, /Explicit null preserved/);

  search('chosenCaption');
  assert.equal(replaceNull().length, 0);
  assert.equal(input('chosenCaption').value, caption);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
});

test('a local draft imported while searching exposes matching field paths without changing saved policy', async t => {
  const policy = { sources: {} };
  const imported = { sources: { primary: { caption: 'Amber palette', density: 'Compact' }, secondary: { caption: 'Muted palette' } } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  const search = term => {
    const input = x.root.querySelector('#cfg-search');
    input.value = term;
    input.oninput({ target: input });
  };

  search('amber');
  await x.action('import');
  const form = x.root.querySelector('#cfg-dialog-form');
  form.querySelector('textarea').value = JSON.stringify(imported);
  await form.onsubmit({ target: form, preventDefault() {} });
  assert.equal(x.root.querySelector('#cfg-search').value, 'amber');
  assert.ok(x.root.querySelector('details[data-path="/sources/primary"]'));
  assert.equal(x.root.querySelector('details[data-path="/sources/secondary"]'), null);
  assert.equal(x.root.querySelectorAll('input[data-pointer]').length, 0);

  search('caption');
  assert.deepEqual([...x.root.querySelectorAll('input[data-pointer]')].map(input => input.value), ['Amber palette', 'Muted palette']);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/primary/density"]'), null);

  assert.deepEqual(x.proposal(), imported);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.changed, [false]);
  assert.equal(x.saves(), 1);
});

test('one display card adds mixed optional defaults and replaces an undeclared null explicitly', async t => {
  const policy = { sources: { card: { caption: 'Keep this caption', legacy: null } } };
  const schema = { properties: { sources: { type: 'object', additionalProperties: { type: 'object', properties: {
    caption: { type: 'string' }, widths: { type: 'array', items: { type: 'number' } },
    showLegend: { type: 'boolean' }, columns: { type: 'integer', minimum: 2 },
    layout: { properties: { spacing: { type: 'string' } } },
  } } } } };
  const x = await editor(t, policy, schema);
  const parent = '/sources/card';
  assert.deepEqual(x.proposal(), policy);
  for (const field of ['layout', 'widths', 'showLegend', 'columns']) {
    x.input(`select[data-add-select="${parent}"]`, field);
  }
  assert.equal(x.root.querySelector(`select[data-pointer="${parent}/showLegend"]`).value, 'false');
  assert.equal(x.root.querySelector(`input[data-pointer="${parent}/columns"]`).value, '2');
  assert.equal(x.proposal().sources.card.legacy, null);
  await x.action('replace-null', { pointer: `${parent}/legacy` });
  assert.deepEqual(x.proposal(), { sources: { card: {
    caption: 'Keep this caption', legacy: '', layout: {}, widths: [], showLegend: false, columns: 2,
  } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('schema-only defaults appear after an explicit selection, with format hints and siblings preserved', async t => {
  const policy = { sources: { selected: { description: 'Untouched', timestamp: '2026-12-30T00:00:00Z' } } };
  const schema = { properties: { sources: { type: 'object', additionalProperties: { type: 'object', properties: {
    description: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' },
    category: { enum: ['small', 'large'] }, labels: { type: 'array', items: { type: 'string' } },
  } } } } };
  const x = await editor(t, policy, schema);
  const marker = x.root.querySelector('[data-pointer="/sources/selected/timestamp"]').closest('.cfg-field');
  assert.match(marker.querySelector('.cfg-path').textContent, /date-time/);
  assert.deepEqual(x.proposal(), policy);
  x.input('[data-add-select="/sources/selected"]', '');
  assert.deepEqual(x.changed, []);
  x.input('[data-add-select="/sources/selected"]', 'category');
  assert.equal(x.root.querySelector('select[data-pointer="/sources/selected/category"]').value, 'small');
  x.input('[data-add-select="/sources/selected"]', 'labels');
  const group = x.root.querySelector('[data-path="/sources/selected/labels"]');
  assert.match(group.querySelector('summary').textContent, /0 items/);
  assert.match(group.textContent, /Empty collection preserved/);
  assert.deepEqual(x.proposal(), { sources: { selected: { ...policy.sources.selected, category: 'small', labels: [] } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('a named synthetic entry retains its schema pattern and escaped editor pointer', async t => {
  const policy = { sources: { display: { labels: { existing: 'unchanged' } } } };
  const pattern = '^[a-z/~-]+$';
  const schema = { properties: { sources: { additionalProperties: { properties: {
    labels: { type: 'object', propertyNames: { pattern }, additionalProperties: { type: 'string' } },
  } } } } };
  const x = await editor(t, policy, schema);
  await x.action('map-add', { pointer: '/sources/display/labels' });
  const form = x.root.querySelector('#cfg-dialog-form');
  const input = form.querySelector('input[name="key"]');
  assert.equal(input.getAttribute('pattern'), pattern);
  input.value = 'label/~';
  await form.onsubmit({ target: form, preventDefault() {} });
  const selector = 'input[data-pointer="/sources/display/labels/label~1~0"]';
  assert.equal(x.root.querySelector(selector).value, '');
  x.input(selector, 'new display label');
  assert.deepEqual(x.proposal().sources.display.labels, { existing: 'unchanged', 'label/~': 'new display label' });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('live numeric refusals follow three rows through a swap, removal and correction', async t => {
  const policy = { sources: { draft: { widths: [10, 20, 30], caption: 'Unchanged' } } };
  const schema = { properties: { sources: { additionalProperties: { properties: {
    widths: { type: 'array', items: { type: 'number' } }, caption: { type: 'string' },
  } } } } };
  const x = await editor(t, policy, schema);
  const parent = '/sources/draft/widths';
  const selector = index => `input[data-pointer="${parent}/${index}"]`;
  const rawWidths = () => [...x.root.querySelectorAll('input[data-type="number"]')].map(input => input.value);

  for (const [index, text] of ['-', '2e', '3.'].entries()) {
    const input = x.root.querySelector(selector(index));
    input.value = text;
    input.oninput({ target: input });
    assert.equal(input.validationMessage, 'Enter a finite JSON number.');
  }
  assert.match(x.root.querySelector('.cfg-message').textContent, /Invalid numeric input retained/);
  await x.action('move-down', { pointer: `${parent}/0` });
  assert.deepEqual(x.proposal().sources.draft.widths, [20, 10, 30]);
  assert.deepEqual(rawWidths(), ['2e', '-', '3.']);
  await x.action('remove', { pointer: `${parent}/0` });
  assert.deepEqual(x.proposal().sources.draft.widths, [10, 30]);
  assert.deepEqual(rawWidths(), ['-', '3.']);

  x.input(selector(1), '31');
  await x.action('export');
  assert.equal(x.exports.length, 0);
  assert.match(x.root.querySelector('.cfg-message').textContent, /Correct or discard invalid numeric input/);
  x.input(selector(0), '11');
  await x.action('export');
  assert.deepEqual(x.exports.at(-1).value, { sources: { draft: { widths: [11, 31], caption: 'Unchanged' } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('using the schema type clears invalid child input while retaining an independent sibling error', async t => {
  const policy = { sources: { draft: { display: { width: 20 }, displayWidth: 40 } } };
  const schema = { properties: { sources: { additionalProperties: { properties: {
    display: { type: 'string' }, displayWidth: { type: 'number' },
  } } } } };
  const x = await editor(t, policy, schema);
  const parent = '/sources/draft/display';
  const width = 'input[data-pointer="/sources/draft/displayWidth"]';
  x.input(`input[data-pointer="${parent}/width"]`, '-');
  x.input(width, '4e');
  await x.action('replace-null', { pointer: parent });
  assert.deepEqual(x.proposal(), { sources: { draft: { display: '', displayWidth: 40 } } });
  assert.equal(x.root.querySelector(`input[data-pointer="${parent}/width"]`), null);
  assert.equal(x.root.querySelector(width).value, '4e');
  const errors = x.root.querySelector('.cfg-errors').textContent;
  assert.match(errors, /displayWidth: enter a finite JSON number/);
  assert.doesNotMatch(errors, /display\/width/);
  await x.action('export');
  assert.equal(x.exports.length, 0, 'the sibling error still blocks exporting');
  x.input(width, '41');
  await x.action('export');
  assert.deepEqual(x.exports.at(-1).value, { sources: { draft: { display: '', displayWidth: 41 } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('unconstrained list items and map entries use editable neutral values without materializing siblings', async t => {
  const policy = { sources: { draft: { notes: [null, { caption: 'Preserve' }], labels: { existing: 'Keep' } } } };
  const schema = { properties: { sources: { additionalProperties: { properties: {
    notes: { type: 'array' }, labels: { type: 'object' },
  } } } } };
  const x = await editor(t, policy, schema);
  const notes = '/sources/draft/notes';
  const labels = '/sources/draft/labels';
  assert.match(x.root.querySelector(`button[data-cfg="replace-null"][data-pointer="${notes}/0"]`).textContent, /Replace null/);
  await x.action('replace-null', { pointer: `${notes}/0` });
  await x.action('append', { pointer: notes });
  assert.deepEqual(x.proposal().sources.draft.notes, ['', { caption: 'Preserve' }, '']);
  x.input(`select[data-change-type="${notes}/2"]`, 'boolean');
  assert.equal(x.root.querySelector(`select[data-pointer="${notes}/2"][data-type]`).value, 'false');

  await x.action('map-add', { pointer: labels });
  const form = x.root.querySelector('#cfg-dialog-form');
  form.querySelector('input[name="key"]').value = 'local-label';
  await form.onsubmit({ target: form, preventDefault() {} });
  const added = `input[data-pointer="${labels}/local-label"]`;
  assert.equal(x.root.querySelector(added).value, '');
  x.input(added, 'New label');
  assert.deepEqual(x.proposal(), { sources: { draft: {
    notes: ['', { caption: 'Preserve' }, false], labels: { existing: 'Keep', 'local-label': 'New label' },
  } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('repeated file selections preserve typed JSON on failure and clear the alert when a retry succeeds', async t => {
  const policy = { sources: { draft: { caption: 'Unchanged' } } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  await x.action('import');
  const field = x.root.querySelector('#cfg-import-file');
  const text = x.root.querySelector('#cfg-import-text');
  const error = x.root.querySelector('#cfg-dialog-error');
  const select = read => field.onchange({ target: { files: [{ size: 64, text: read }] } });
  let finishOlder;
  const older = select(() => new Promise(resolve => { finishOlder = resolve; }));
  const pendingDraft = '{"caption":"Typed locally"}';
  text.value = pendingDraft;
  await select(async () => { throw new Error('synthetic read detail'); });
  assert.equal(text.value, pendingDraft);
  assert.match(error.textContent, /local file could not be read/);
  assert.doesNotMatch(error.textContent, /synthetic read detail/);
  finishOlder('{"caption":"Superseded file"}');
  await older;
  assert.equal(text.value, pendingDraft);
  assert.equal(text.isConnected, true);
  assert.match(error.textContent, /local file could not be read/);

  let rejectOlder;
  const staleFailure = select(() => new Promise((_, reject) => { rejectOlder = reject; }));
  const replacement = '{"caption":"Replacement selection"}';
  await select(async () => replacement);
  assert.equal(text.value, replacement);
  assert.equal(error.textContent, '');
  rejectOlder(new Error('stale read detail'));
  await staleFailure;
  assert.equal(text.value, replacement);
  assert.equal(error.textContent, '');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('typing in the import dialog supersedes a pending local file read', async t => {
  const policy = { sources: { caption: 'Saved caption' } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  await x.action('import');
  const picker = x.root.querySelector('#cfg-import-file');
  const textarea = x.root.querySelector('#cfg-import-text');
  let finish;
  const reading = picker.onchange({ target: { files: [{ size: 64, text: () => new Promise(resolve => { finish = resolve; }) }] } });
  const typed = '{"caption":"Typed after selection"}';
  textarea.value = typed;
  x.event(textarea, 'input');
  finish('{"caption":"Earlier file selection"}');
  await reading;

  assert.equal(textarea.value, typed);
  assert.equal(x.root.querySelector('#cfg-dialog-error').textContent, '');
  assert.deepEqual(x.proposal(), policy);
  assert.equal(x.saves(), 0);
});

test('a later import submission keeps its validation alert when an earlier read settles', async t => {
  const policy = { sources: { caption: 'Saved caption' } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  await x.action('import');
  const dialog = x.root.querySelector('#cfg-dialog');
  const form = dialog.querySelector('form');
  const picker = dialog.querySelector('#cfg-import-file');
  const textarea = dialog.querySelector('#cfg-import-text');
  const error = dialog.querySelector('#cfg-dialog-error');
  const typed = '{"caption":';
  textarea.value = typed;
  x.event(textarea, 'input');
  let finish;
  const reading = picker.onchange({ target: { files: [{ size: 64, text: () => new Promise(resolve => { finish = resolve; }) }] } });
  await form.onsubmit({ target: form, preventDefault() {} });
  const validation = error.textContent;
  assert.match(validation, /Invalid JSON/);

  finish('{"caption":"Earlier file selection"}');
  await reading;
  assert.equal(dialog.open, true);
  assert.equal(textarea.value, typed);
  assert.equal(error.textContent, validation);
  assert.deepEqual(x.proposal(), policy);
  assert.equal(x.saves(), 0);
});

test('a dismissed import dialog ignores pending success and failure while its controls stay connected', async t => {
  const policy = { sources: { caption: 'Saved caption' } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  const settled = [];
  for (const failure of [false, true]) {
    await x.action('import');
    const dialog = x.root.querySelector('#cfg-dialog');
    const picker = dialog.querySelector('#cfg-import-file');
    const textarea = dialog.querySelector('#cfg-import-text');
    const error = dialog.querySelector('#cfg-dialog-error');
    const typed = '{"caption":"Keep the dismissed draft"}';
    textarea.value = typed;
    x.event(textarea, 'input');
    let resolve, reject;
    const reading = picker.onchange({ target: { files: [{ size: 64, text: () => new Promise((yes, no) => { resolve = yes; reject = no; }) }] } });
    await x.action('close');
    assert.equal(dialog.open, false);
    assert.equal(textarea.isConnected, true);
    assert.equal(error.isConnected, true);

    if (failure) reject(new Error('Synthetic closed read detail'));
    else resolve('{"caption":"Earlier file selection"}');
    await reading;
    settled.push({ value: textarea.value, error: error.textContent });
  }
  assert.deepEqual(settled, Array.from({ length: 2 }, () => ({ value: '{"caption":"Keep the dismissed draft"}', error: '' })));
  assert.deepEqual(x.proposal(), policy);
  assert.equal(x.saves(), 0);
});

test('reopening the editor recovers after an unavailable or unreadable bundled schema', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const { configuration } = await import(`./local/configuration.js?retry-schema=${++sequence}`);
  const policy = { sources: { kept: { description: 'Saved policy' } } };
  const draft = { sources: { kept: { description: 'Keep this draft' } } };
  const state = { policy, nativeEditor: { original: structuredClone(policy), document: draft } };
  const before = structuredClone(state);
  const hooks = {
    changed: () => assert.fail('schema recovery must not edit'),
    save: () => assert.fail('schema recovery must not save'),
  };
  const requests = [];
  const failed = { ok: false };
  const unreadable = { ok: true, json: async () => { throw new Error('fixture parser detail'); } };
  const valid = { ok: true, json: async () => ({ properties: { sources: { type: 'object' } } }) };
  const responses = [failed, unreadable, valid];
  globalThis.fetch = async path => {
    requests.push(path);
    return responses.shift();
  };

  for (const count of [1, 2]) {
    await Promise.all([configuration(root, state, hooks), configuration(root, state, hooks)]);
    assert.equal(root.querySelector('h1').textContent, 'Schema unavailable');
    assert.match(root.textContent, /Return to the workbench and reopen Configuration to keep your draft/);
    assert.doesNotMatch(root.textContent, /fixture parser detail/);
    assert.equal(requests.length, count);
    assert.deepEqual(state, before);
  }

  for (let view = 0; view < 2; view++) {
    await configuration(root, state, hooks);
    assert.equal(root.querySelector('input[data-pointer="/sources/kept/description"]').value, 'Keep this draft');
    assert.deepEqual(state, before);
  }
  assert.deepEqual(requests, Array(3).fill('/local/policy-schema.json'));
  assert.deepEqual(x.writes, []);
});

test('the toolbar disclosure retains its state across search renders and restores keyboard focus', async t => {
  const policy = { sources: { caption: 'Collection label', notes: 'Keep this too' } };
  const schema = { properties: { sources: { type: 'object', additionalProperties: { type: 'string' } } } };
  const x = await editor(t, policy, schema);
  const search = value => {
    const input = x.root.querySelector('#cfg-search');
    input.value = value;
    input.oninput({ target: input });
    assert.equal(x.document.activeElement, x.root.querySelector('#cfg-search'));
  };
  const original = x.root.querySelector('.cfg-more');
  assert.equal(original.open, false);
  original.open = true;
  original.ontoggle();

  search('caption');
  const replacement = x.root.querySelector('.cfg-more');
  assert.notEqual(replacement, original);
  assert.equal(replacement.open, true);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/caption"]').value, 'Collection label');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/notes"]'), null);

  let cancelled = false;
  replacement.onkeydown({ key: 'Escape', preventDefault: () => { cancelled = true; } });
  assert.equal(cancelled, true);
  assert.equal(replacement.open, false);
  assert.equal(x.document.activeElement, replacement.querySelector('summary'));
  replacement.ontoggle();
  search('');
  assert.equal(x.root.querySelector('.cfg-more').open, false);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/notes"]').value, 'Keep this too');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
  assert.deepEqual(x.exports, []);
});

test('desktop navigation and the compact picker share one current section and preserve unsupported labels', async t => {
  const extra = 'Notes & <index>';
  const policy = { sources: {}, [extra]: { caption: 'Keep this visible' } };
  const schema = { properties: { sources: { type: 'object' }, updates: { type: 'object' } } };
  const x = await editor(t, policy, schema);
  const picker = () => x.root.querySelector('#cfg-section-picker');
  const navigation = () => x.root.querySelector('nav[aria-label="Configuration sections"]');
  function assertCurrent(section, expanded) {
    const current = [...navigation().querySelectorAll('button[aria-current="page"]')];
    assert.deepEqual(current.map(button => button.dataset.section), [section]);
    assert.deepEqual(picker().options.filter(option => option.hasAttribute('selected')).map(option => option.value), [section]);
    assert.equal(navigation().querySelector('.cfg-nav-advanced').open, expanded);
  }

  assertCurrent('sources', false);
  const compact = picker();
  compact.value = 'updates';
  await compact.onchange({ target: compact });
  assertCurrent('updates', true);
  assert.match(x.root.querySelector('.cfg-section-head').textContent, /Release awareness.*Absent/);

  const option = picker().options.find(item => item.value === extra);
  const button = navigation().querySelectorAll('button').find(item => item.dataset.section === extra);
  assert.equal(option.textContent, `Unsupported: ${extra}`);
  assert.match(button.textContent, /^Unsupported: Notes & <index>configured$/);
  assert.equal(navigation().querySelector('index'), null);
  await x.action('section', { section: extra });
  assertCurrent(extra, false);
  assert.match(x.root.querySelector('.cfg-section-head').textContent, /Unsupported: Notes & <index>/);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
});

test('the editor shows explicit null and numeric bounds while a local display toggle preserves value types', async t => {
  const policy = { sources: { caption: null, width: 4, showLegend: false, palette: ['teal'] } };
  const schema = { properties: { sources: { type: 'object', properties: {
    caption: { type: 'string' }, width: { type: 'integer', minimum: 2, maximum: 8 },
    showLegend: { type: 'boolean' }, palette: { type: 'array' },
  } } } };
  const x = await editor(t, policy, schema);
  const nullAction = x.root.querySelector('button[data-cfg="replace-null"][data-pointer="/sources/caption"]');
  assert.match(nullAction.closest('.cfg-field').textContent, /Explicit null preserved/);
  assert.deepEqual([...x.root.querySelectorAll('.cfg-field .cfg-path')].map(path => path.textContent), [
    '/sources/caption', '/sources/width · min 2 · max 8', '/sources/showLegend', '/sources/palette/0',
  ]);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/width"]').getAttribute('inputmode'), 'decimal');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/palette/0"]').value, 'teal');
  assert.deepEqual(x.proposal(), policy);

  const toggle = 'select[data-pointer="/sources/showLegend"]';
  assert.equal(x.root.querySelector(toggle).value, 'false');
  x.input(toggle, 'true');
  assert.equal(x.root.querySelector(toggle).value, 'true');
  assert.equal(x.proposal().sources.showLegend, true);
  x.input(toggle, 'false');
  assert.equal(x.root.querySelector(toggle).value, 'false');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('mixed leaf controls distinguish numeric and mismatched inputs while preserving optional nulls', async t => {
  const policy = { sources: { columns: 4, gap: 2.5, rows: 'wide', caption: null, note: null, legend: false, density: 'compact' } };
  const schema = { properties: { sources: { type: 'object', properties: {
    columns: { type: 'integer' }, gap: { type: 'integer' }, rows: { type: 'integer', minimum: 2 },
    caption: { type: 'string' }, note: {}, legend: { type: 'boolean' }, density: { enum: ['compact', 'spacious'] },
  } } } };
  const x = await editor(t, policy, schema);
  const control = name => x.root.querySelector(`input[data-pointer="/sources/${name}"]`);
  const repair = name => x.root.querySelectorAll(`button[data-cfg="replace-null"][data-pointer="/sources/${name}"]`);

  assert.equal(control('columns').getAttribute('inputmode'), 'decimal');
  assert.equal(control('columns').value, '4');
  assert.deepEqual(repair('columns'), []);
  assert.equal(control('gap').value, '2.5');
  assert.match(control('gap').closest('.cfg-field').textContent, /expected integer/);
  assert.deepEqual(repair('gap'), []);
  assert.equal(repair('rows').length, 1);
  assert.equal(repair('rows')[0].textContent, 'Use schema type');
  assert.equal(repair('caption').length, 1);
  assert.equal(repair('caption')[0].textContent, 'Replace null');
  assert.equal(x.root.querySelector('select[data-change-type="/sources/note"]').value, 'null');
  assert.equal(x.root.querySelector('select[data-pointer="/sources/legend"]').value, 'false');
  assert.equal(x.root.querySelector('select[data-pointer="/sources/density"]').value, 'compact');
  assert.deepEqual(x.proposal(), policy);

  await x.action('replace-null', { pointer: '/sources/rows' });
  assert.equal(control('rows').value, '2');
  assert.deepEqual(repair('rows'), []);
  assert.deepEqual(x.proposal(), { sources: { ...policy.sources, rows: 2 } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('a duplicate display-label entry keeps the dialog and draft available for correction', async t => {
  const policy = { sources: { labels: { legend: 'Existing legend' }, caption: 'Keep this sibling' } };
  const schema = { properties: { sources: { type: 'object', properties: {
    labels: { type: 'object', additionalProperties: { type: 'string' } }, caption: { type: 'string' },
  } } } };
  const x = await editor(t, policy, schema);
  await x.action('map-add', { pointer: '/sources/labels' });
  const dialog = x.root.querySelector('#cfg-dialog');
  const form = dialog.querySelector('form');
  const entry = form.querySelector('input[name="key"]');
  const submit = () => form.onsubmit({ target: form, preventDefault() {} });
  entry.value = 'legend';
  await submit();
  assert.equal(x.root.querySelector('#cfg-dialog'), dialog);
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector('[role="alert"]').textContent, 'This entry already exists. No sibling was overwritten.');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.changed, []);

  entry.value = 'subtitle';
  await submit();
  assert.equal(x.root.querySelector('#cfg-dialog').open, false);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/labels/subtitle"]').value, '');
  assert.deepEqual(x.proposal(), { sources: { ...policy.sources, labels: { legend: 'Existing legend', subtitle: '' } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
  assert.deepEqual(x.exports, []);
});

test('deleting a middle display row preserves pending input on both surviving rows through undo', async t => {
  const policy = { sources: { widths: [10, 20, 30], caption: 'Keep this label' } };
  const schema = { properties: { sources: { type: 'object', properties: {
    widths: { type: 'array', items: { type: 'number' } }, caption: { type: 'string' },
  } } } };
  const x = await editor(t, policy, schema);
  const path = '/sources/widths';
  const width = index => `input[data-pointer="${path}/${index}"]`;
  const displayedWidths = () => x.root.querySelectorAll('input[data-type="number"]').map(input => input.value);
  for (const [index, text] of ['1e', '2.', '-'].entries()) {
    x.input(width(index), text);
  }

  await x.action('remove', { pointer: `${path}/1` });
  assert.deepEqual(displayedWidths(), ['1e', '-']);
  assert.deepEqual(x.proposal().sources.widths, [10, 30]);
  assert.equal(x.root.querySelector(width(2)), null);
  assert.match(x.root.querySelector('section[aria-label="Validation findings"]').textContent, /2 validation finding/);
  assert.equal(x.root.querySelector('input[data-pointer="/sources/caption"]').value, 'Keep this label');

  await x.action('undo-remove');
  assert.deepEqual(displayedWidths(), ['1e', '2.', '-']);
  assert.deepEqual(x.proposal(), policy);
  assert.match(x.root.querySelector('section[aria-label="Validation findings"]').textContent, /3 validation finding/);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('removing a display group allows export and Undo restores the hidden pending input', async t => {
  const policy = { sources: { caption: 'Keep this caption', display: { widths: [8, 12] } } };
  const schema = { properties: { sources: { type: 'object', properties: {
    caption: { type: 'string' }, display: { type: 'object', properties: {
      widths: { type: 'array', items: { type: 'number' } },
    } },
  } } } };
  const x = await editor(t, policy, schema);
  const display = '/sources/display';
  const row = `${display}/widths/0`;
  const control = `input[data-pointer="${row}"]`;
  x.input(control, '-');

  await x.action('remove', { pointer: row });
  assert.deepEqual(x.proposal().sources.display.widths, [12]);
  await x.action('undo-remove');
  assert.equal(x.root.querySelector(control).value, '-');

  await x.action('remove', { pointer: display });
  assert.equal(x.root.querySelector(`details[data-path="${display}"]`), null);
  assert.match(x.root.querySelector('.cfg-errors').textContent, /No browser schema findings/);
  await x.action('export');
  assert.deepEqual(x.exports, [{ filename: 'cq-local-configuration.json', value: { sources: { caption: 'Keep this caption' } } }]);

  await x.action('undo-remove');
  assert.equal(x.root.querySelector(control).value, '-');
  assert.match(x.root.querySelector('.cfg-errors').textContent, /enter a finite JSON number/);

  await x.action('remove', { pointer: '/sources/caption' });
  assert.equal(x.root.querySelector('input[data-pointer="/sources/caption"]'), null);
  assert.equal(x.root.querySelector(control).value, '-');
  await x.action('export');
  assert.equal(x.exports.length, 1);
  await x.action('undo-remove');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('explicitly replacing null labels honors declared list choices and preserves editable legacy fields', async t => {
  const policy = { sources: { display: { fixed: [null], free: [null], legacyLabel: null, caption: 'Unchanged' } } };
  const schema = { properties: { sources: { type: 'object', properties: { display: { type: 'object', properties: {
    fixed: { type: 'array', items: { enum: ['Compact', 'Spacious'] } },
    free: { type: 'array' }, caption: { type: 'string' },
  } } } } } };
  const x = await editor(t, policy, schema);
  const fixed = '/sources/display/fixed/0';
  const free = '/sources/display/free/0';
  const legacy = '/sources/display/legacyLabel';
  assert.equal(x.root.querySelectorAll('button[data-cfg="replace-null"]').length, 3);
  assert.deepEqual(x.proposal(), policy);

  await x.action('replace-null', { pointer: fixed });
  const choice = x.root.querySelector(`select[data-pointer="${fixed}"]`);
  assert.equal(choice.getAttribute('aria-label'), fixed);
  assert.deepEqual(choice.options.map(option => option.value), ['Compact', 'Spacious']);
  assert.equal(choice.value, 'Compact');
  assert.equal(x.proposal().sources.display.free[0], null);
  await x.action('replace-null', { pointer: free });
  const editable = x.root.querySelector(`input[data-pointer="${free}"]`);
  assert.equal(editable.getAttribute('data-type'), 'string');
  assert.equal(editable.value, '');
  assert.equal(x.proposal().sources.display.legacyLabel, null);

  await x.action('replace-null', { pointer: legacy });
  const legacyControl = x.root.querySelector(`input[data-pointer="${legacy}"]`);
  assert.equal(legacyControl.getAttribute('aria-label'), legacy);
  assert.equal(legacyControl.value, '');
  x.input(`input[data-pointer="${legacy}"]`, 'Retained title');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/display/caption"]').value, 'Unchanged');
  assert.deepEqual(x.proposal().sources.display, { fixed: ['Compact'], free: [''], legacyLabel: 'Retained title', caption: 'Unchanged' });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('an optional section without schema metadata stays absent until explicitly added to the proposal', async t => {
  const policy = { version: 1 };
  const schema = { properties: { version: { type: 'integer' }, updates: { type: 'object', properties: { summary: { type: 'string' } } } } };
  const x = await editor(t, policy, schema);
  assert.match(x.root.querySelector('.cfg-absent').textContent, /Rendering does not insert it/);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.changed, []);

  await x.action('add-root', { section: 'sources' });
  const control = x.root.querySelector('input[data-pointer="/sources"]');
  assert.equal(control.getAttribute('aria-label'), '/sources');
  assert.equal(control.getAttribute('data-type'), 'string');
  assert.equal(control.value, '');
  assert.equal(x.root.querySelector('.cfg-absent'), null);
  assert.deepEqual(x.proposal(), { version: 1, sources: '' });

  await x.action('section', { section: 'updates' });
  assert.match(x.root.querySelector('.cfg-absent').textContent, /Rendering does not insert it/);
  await x.action('add-root', { section: 'updates' });
  assert.match(x.root.querySelector('details[data-path="/updates"] summary').textContent, /0 set fields/);
  assert.ok(x.root.querySelector('select[data-add-select="/updates"] option[value="summary"]'));
  assert.deepEqual(x.proposal(), { version: 1, sources: '', updates: {} });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('the editor renders composed schema fields with public help paths and keeps unknown entries visible', async t => {
  const key = 'card/~example';
  const unknown = 'older & <label>';
  const policy = { sources: { [key]: { widths: [6], showLegend: false, [unknown]: 'Keep me' } } };
  const schema = {
    properties: { sources: { type: 'object', additionalProperties: { allOf: [{ $ref: '#/$defs/card' }] } } },
    $defs: { card: { additionalProperties: false, properties: {
      widths: { type: 'array', items: { type: 'integer', minimum: 2, maximum: 8 } },
      showLegend: { type: 'boolean' }, layout: { enum: ['Compact', 'Spacious'] },
    } } },
  };
  const x = await editor(t, policy, schema);
  const path = '/sources/card~1~0example';
  const card = x.root.querySelector(`details[data-path="${path}"]`);
  assert.equal(card.getAttribute('data-help-schema'), '/sources/{id}');

  const width = card.querySelector(`input[data-pointer="${path}/widths/0"]`);
  assert.equal(width.getAttribute('aria-label'), `${path}/widths/0`);
  assert.equal(width.getAttribute('data-help-schema'), '/sources/{id}/widths/*');
  assert.equal(width.getAttribute('inputmode'), 'decimal');
  assert.equal(width.value, '6');
  assert.equal(width.closest('.cfg-field').querySelector('.cfg-path').textContent, `${path}/widths/0 · min 2 · max 8`);
  const legend = card.querySelector(`select[data-pointer="${path}/showLegend"]`);
  assert.equal(legend.getAttribute('data-help-schema'), '/sources/{id}/showLegend');
  assert.equal(legend.value, 'false');
  assert.ok(card.querySelector(`select[data-add-select="${path}"] option[value="layout"]`));

  const unsupported = card.querySelector('.cfg-unsupported');
  assert.equal(unsupported.textContent, `Unsupported field preserved: ${unknown}. Native schema rejects it.`);
  assert.equal(unsupported.querySelector('label'), null);
  const retained = card.querySelectorAll('input[data-pointer]').find(input => input.dataset.pointer === `${path}/${unknown}`);
  assert.equal(retained.value, 'Keep me');
  assert.equal(retained.getAttribute('data-help-schema'), null);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);

  await x.action('coverage');
  const [inventory] = x.exports;
  assert.equal(inventory.filename, 'cq-schema-control-coverage.json');
  assert.equal(inventory.value.runtimeQualification, false);
  const paths = new Map(inventory.value.paths.map(entry => [entry.path, entry]));
  assert.equal(paths.get('/sources/{id}/widths/*').control, 'numeric input');
  assert.equal(paths.get('/sources/{id}/showLegend').control, 'boolean select');
  assert.equal(paths.get('/sources/{id}/layout').control, 'select');
  assert.equal(JSON.stringify(inventory).includes(key), false);
  assert.equal(JSON.stringify(inventory).includes(unknown), false);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
});

test('one editor revalidates mixed display fields after rejecting a non-finite draft number', async t => {
  const policy = { sources: { width: 4, density: 'legacy', showLegend: false } };
  const schema = { properties: { sources: { type: 'object', properties: {
    width: { type: 'number', minimum: 2, maximum: 8 },
    density: { enum: ['Compact', 'Spacious'] },
    showLegend: { type: 'boolean' },
  } } } };
  const x = await editor(t, policy, schema);
  const message = () => x.root.querySelector('.cfg-message').textContent;
  const findings = () => x.root.querySelector('.cfg-errors').textContent;
  const width = 'input[data-pointer="/sources/width"]';
  const density = 'select[data-pointer="/sources/density"]';
  const legend = 'select[data-pointer="/sources/showLegend"]';

  await x.action('validate');
  assert.match(message(), /^Validation rejected this proposal/);
  assert.match(findings(), /\/sources\/density: must be a supported enum value/);
  assert.equal(x.root.querySelector(density).options[0].textContent, 'Unsupported/unknown: legacy');

  const pendingWidth = x.root.querySelector(width);
  pendingWidth.value = '1e999';
  pendingWidth.oninput({ target: pendingWidth });
  assert.equal(pendingWidth.validationMessage, 'Enter a finite JSON number.');
  await x.action('validate');
  assert.match(findings(), /\/sources\/width: enter a finite JSON number/);
  assert.equal(x.root.querySelector(width).value, '1e999');
  assert.deepEqual(x.proposal(), policy);

  x.input(width, '6e0');
  x.input(density, 'Compact');
  x.input(legend, 'true');
  await x.action('validate');
  assert.match(message(), /^Checked locally: schema and references passed/);
  assert.match(findings(), /No browser schema findings/);
  assert.equal(x.root.querySelector(width).value, '6');
  assert.deepEqual(x.proposal(), { sources: { width: 6, density: 'Compact', showLegend: true } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
  assert.deepEqual(x.exports, []);
});

test('changing between named-label dialogs keeps their schema controls distinct and cancels tentative names', async t => {
  const enumeratedLabel = 'alternate & <caption>';
  const pattern = '^[a-z][a-z-]*$';
  const policy = { sources: { choices: {}, patterned: {}, plain: {} } };
  const schema = { properties: { sources: { type: 'object', properties: {
    choices: { type: 'object', additionalProperties: { type: 'string' }, propertyNames: { enum: ['primary', enumeratedLabel] } },
    patterned: { type: 'object', additionalProperties: { type: 'string' }, propertyNames: { pattern } },
    plain: { type: 'object', additionalProperties: { type: 'string' } },
  } } } };
  const x = await editor(t, policy, schema);
  const dialog = () => x.root.querySelector('#cfg-dialog');

  await x.action('map-add', { pointer: '/sources/choices' });
  assert.equal(dialog().open, true);
  assert.equal(dialog().getAttribute('aria-labelledby'), 'cfg-dialog-title');
  assert.equal(dialog().querySelector('#cfg-dialog-title').textContent, 'Add named configuration entry');
  const select = dialog().querySelector('select[name="key"]');
  assert.deepEqual(select.options.map(option => option.textContent), ['primary', enumeratedLabel]);
  select.value = enumeratedLabel;
  await x.action('close');
  assert.equal(dialog().open, false);

  await x.action('map-add', { pointer: '/sources/patterned' });
  const patterned = dialog().querySelector('input[name="key"]');
  assert.equal(patterned.getAttribute('pattern'), pattern);
  patterned.value = 'tentative-label';
  await x.action('close');

  await x.action('map-add', { pointer: '/sources/plain' });
  const plain = dialog().querySelector('input[name="key"]');
  assert.equal(plain.value, '');
  assert.equal(plain.getAttribute('pattern'), null);
  assert.equal(plain.getAttribute('maxlength'), '100');
  assert.equal(plain.hasAttribute('required'), true);
  await x.action('close');
  assert.equal(dialog().open, false);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
});

test('a schema loaded after leaving the editor is used when the retained draft is reopened', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const policy = { sources: { caption: 'Saved caption' } };
  const draft = { sources: { caption: 'Retained editor caption' } };
  const state = { policy, nativeEditor: { original: structuredClone(policy), document: draft } };
  const before = structuredClone(state);
  const hooks = {
    changed: () => assert.fail('schema navigation must not edit the draft'),
    save: () => assert.fail('schema navigation must not save the draft'),
  };
  let complete;
  const requests = [];
  globalThis.fetch = path => {
    requests.push(path);
    assert.equal(requests.length, 1);
    assert.equal(path, '/local/policy-schema.json');
    return new Promise(resolve => { complete = resolve; });
  };
  const { configuration } = await import(`./local/configuration.js?leave-successful-schema=${++sequence}`);
  const initial = configuration(root, state, hooks);
  assert.match(root.querySelector('[role="status"]').textContent, /Loading the bundled local schema/);
  x.location.hash = '#/workbench';
  root.innerHTML = '<main><h1>Current workbench</h1></main>';
  const workbench = root.querySelector('main');
  complete({ ok: true, json: async () => ({ properties: { sources: { type: 'object' } } }) });
  await initial;
  assert.equal(root.querySelector('main'), workbench);
  assert.deepEqual(state, before);

  x.location.hash = '#/configuration';
  await configuration(root, state, hooks);
  assert.equal(root.querySelector('input[data-pointer="/sources/caption"]').value, 'Retained editor caption');
  assert.deepEqual(requests, ['/local/policy-schema.json']);
  assert.deepEqual(state, before);
  assert.deepEqual(x.writes, []);
});

test('owned offline editor contrasts typed defaults with neutral list and map entries in one proposal', async t => {
  const policy = { sources: { widths: [], notes: [], labels: {}, switches: {} } };
  const schema = { properties: { sources: { properties: {
    widths: { type: 'array', items: { type: 'integer', minimum: 7 } },
    notes: { type: 'array' },
    labels: { type: 'object' },
    switches: { type: 'object', additionalProperties: { type: 'boolean' } },
  } } } };
  const x = await editor(t, policy, schema);
  for (const name of ['widths', 'notes']) {
    await x.action('append', { pointer: `/sources/${name}` });
  }
  for (const name of ['labels', 'switches']) {
    await x.action('map-add', { pointer: `/sources/${name}` });
    const form = x.root.querySelector('#cfg-dialog form');
    form.querySelector('[name="key"]').value = 'preview';
    await form.onsubmit({ target: form, preventDefault() {} });
  }
  assert.equal(x.root.querySelector('input[data-pointer="/sources/widths/0"]').value, '7');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/notes/0"]').value, '');
  assert.equal(x.root.querySelector('input[data-pointer="/sources/labels/preview"]').value, '');
  assert.equal(x.root.querySelector('select[data-pointer="/sources/switches/preview"]').value, 'false');
  assert.deepEqual(x.proposal(), { sources: { widths: [7], notes: [''], labels: { preview: '' }, switches: { preview: false } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('owned offline editor exports the full schema inventory while its display is filtered', async t => {
  const policy = { sources: { caption: 'Visible label', width: 6 } };
  const schema = { properties: { sources: { properties: {
    caption: { type: 'string' }, width: { type: 'integer' },
  } } } };
  const x = await editor(t, policy, schema);
  const search = x.root.querySelector('#cfg-search');
  search.value = 'caption';
  search.oninput({ target: search });
  assert.ok(x.root.querySelector('input[data-pointer="/sources/caption"]'));
  assert.equal(x.root.querySelector('input[data-pointer="/sources/width"]'), null);
  await x.action('coverage');
  const [{ value, filename }] = x.exports;
  assert.equal(filename, 'cq-schema-control-coverage.json');
  assert.equal(value.runtimeQualification, false);
  assert.deepEqual(value.paths.map(({ path }) => path), ['/', '/sources', '/sources/caption', '/sources/width']);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.changed, []);
  assert.equal(x.saves(), 0);
});

test('a saved invalid display draft can be reopened and repaired without changing the accepted policy early', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const policy = { sources: { width: 6, label: 'Saved layout' } };
  const state = { policy: structuredClone(policy) };
  const schema = { properties: { sources: { properties: {
    width: { type: 'integer', minimum: 2, maximum: 8 }, label: { type: 'string' },
  } } } };
  const writes = [];
  const hooks = { changed() {}, save() { writes.push(structuredClone(state)); } };
  globalThis.fetch = async path => {
    assert.equal(path, '/local/policy-schema.json');
    return { ok: true, json: async () => schema };
  };
  const { configuration } = await import(`./local/configuration.js?retained-display-repair=${++sequence}`);
  const width = () => root.querySelector('input[data-pointer="/sources/width"]');
  const enterWidth = value => {
    const input = width();
    input.value = value;
    input.onchange({ target: input });
  };
  const save = () => root.onclick({ target: root.querySelector('[data-cfg="save"]'), preventDefault() {} });
  const status = () => root.querySelector('.cfg-message').textContent;
  await configuration(root, state, hooks);

  enterWidth('9e');
  await save();
  assert.match(status(), /Correct or discard invalid numeric inputs/);
  assert.deepEqual(writes, []);
  enterWidth('9');
  await save();
  assert.match(status(), /Saved locally as an INVALID draft/);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].policy, policy);
  assert.deepEqual(writes[0].nativeEditor.document, { sources: { width: 9, label: 'Saved layout' } });

  await configuration(root, state, hooks);
  assert.equal(width().value, '9');
  assert.match(root.querySelector('.cfg-errors').textContent, /maximum 8/);
  assert.deepEqual(state.policy, policy);
  enterWidth('7');
  await save();
  assert.match(status(), /Saved locally\. No native validation or activation occurred/);
  assert.equal(writes.length, 2);
  assert.deepEqual(state.policy, { sources: { width: 7, label: 'Saved layout' } });
});

test('a remount requested during local export retains the newly opening configuration view', async t => {
  const x = browser(t, { hash: '#/configuration' });
  const root = x.document.querySelector('#app');
  const previous = { policy: { sources: { label: 'Previous proposal' } } };
  const current = { policy: { sources: { label: 'Current proposal' } } };
  const stable = { changed: () => assert.fail('export must not edit'), save: () => assert.fail('export must not save') };
  const { configuration } = await import(`./local/configuration.js?export-remount=${++sequence}`);
  globalThis.fetch = async path => {
    assert.equal(path, '/local/policy-schema.json');
    return { ok: true, json: async () => ({ properties: { sources: { type: 'object' } } }) };
  };
  let remount;
  await configuration(root, previous, {
    ...stable,
    exportJSON: (value, filename) => {
      assert.deepEqual(value, previous.policy);
      assert.equal(filename, 'cq-local-configuration.json');
      remount = configuration(root, current, stable);
    },
  });
  const exportButton = root.querySelector('[data-cfg="export"]');
  await root.onclick({ target: exportButton });
  assert.ok(remount);
  await remount;
  assert.equal(root.querySelector('input[data-pointer="/sources/label"]').value, 'Current proposal');
  assert.doesNotMatch(root.querySelector('.cfg-message').textContent, /exported/);
  assert.deepEqual(x.writes, []);
});

test('configuration editor undo ignores a previously mounted control after a later field edit', async t => {
  const policy = { sources: { caption: 'Saved caption', label: 'Original label' } };
  const x = await editor(t, policy, { properties: { sources: { type: 'object' } } });
  const removed = '/sources/caption';
  await x.action('remove', { pointer: removed });
  await x.action('undo-remove');
  assert.deepEqual(x.proposal(), policy);
  await x.action('remove', { pointer: '/sources/label' });
  assert.equal(x.root.querySelector('input[data-pointer="/sources/label"]'), null);
  await x.action('undo-remove');
  assert.deepEqual(x.proposal(), policy);

  await x.action('remove', { pointer: removed });
  const previousUndo = x.root.querySelector('[data-cfg="undo-remove"]');
  assert.ok(previousUndo.isConnected);
  const label = x.root.querySelector('input[data-pointer="/sources/label"]');
  label.value = 'New label';
  label.oninput({ target: label });
  assert.equal(previousUndo.isConnected, false);
  const before = [...x.changed];
  await x.root.onclick({ target: previousUndo, preventDefault() {} });
  assert.deepEqual(x.changed, before);
  await x.action('export');
  assert.deepEqual(x.exports[0].value, { sources: { label: 'New label' } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('configuration editor refuses replacement across sections until the current display draft is discarded', async t => {
  const policy = { sources: { label: 'Saved label' }, repository: { caption: 'Saved caption' } };
  const schema = { properties: { sources: { type: 'object' }, repository: { type: 'object' } } };
  const x = await editor(t, policy, schema);
  const localFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async path => { requests.push(path); return localFetch(path); };
  await x.action('load-linux');
  await x.action('section', { section: 'repository' });
  x.input('input[data-pointer="/repository/caption"]', 'Unsaved caption');
  for (const [action, description] of [['load-policy', 'loading the saved policy'],
    ['load-linux', 'loading a different source'], ['import', 'importing']]) {
    await x.action(action);
    assert.equal(x.root.querySelector('.cfg-message').textContent, `Save or discard the current proposal before ${description}.`);
    assert.equal(x.root.querySelector('input[data-pointer="/repository/caption"]').value, 'Unsaved caption');
    assert.equal(x.root.querySelector('#cfg-dialog').open, false);
  }
  assert.deepEqual(requests, ['/local/linux-example.json']);
  await x.action('discard');
  await x.action('load-linux');
  assert.deepEqual(requests, ['/local/linux-example.json', '/local/linux-example.json']);
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
});

test('configuration editor keeps an earlier export intact across an invalid number and its correction', async t => {
  const policy = { sources: { width: 6, caption: 'Saved caption' } };
  const schema = { properties: { sources: { properties: { width: { type: 'number' }, caption: { type: 'string' } } } } };
  const x = await editor(t, policy, schema);
  const width = 'input[data-pointer="/sources/width"]';
  await x.action('export');
  x.input(width, '9e');
  await x.action('export');
  assert.match(x.root.querySelector('.cfg-message').textContent, /Correct or discard invalid numeric input/);
  assert.equal(x.root.querySelector(width).value, '9e');
  assert.equal(x.exports.length, 1);
  x.input(width, '9');
  await x.action('export');
  assert.deepEqual(x.exports.map(item => item.value), [policy, { sources: { width: 9, caption: 'Saved caption' } }]);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('configuration editor refuses multiple existing labels before accepting a distinct case', async t => {
  const policy = { sources: { labels: { Legend: 'First saved label', Caption: 'Second saved label' } } };
  const schema = { properties: { sources: { properties: {
    labels: { type: 'object', additionalProperties: { type: 'string' } },
  } } } };
  const x = await editor(t, policy, schema);
  await x.action('map-add', { pointer: '/sources/labels' });
  const dialog = x.root.querySelector('#cfg-dialog');
  const form = dialog.querySelector('form');
  const key = form.querySelector('[name="key"]');
  const submit = () => form.onsubmit({ target: form, preventDefault() {} });
  for (const label of ['Legend', 'Caption']) {
    key.value = label;
    await submit();
    assert.equal(dialog.open, true);
    assert.equal(key.value, label);
    assert.match(dialog.querySelector('[role="alert"]').textContent, /No sibling was overwritten/);
    assert.deepEqual(x.proposal(), policy);
    assert.deepEqual(x.changed, []);
  }
  key.value = 'legend';
  await submit();
  assert.equal(x.root.querySelector('#cfg-dialog').open, false);
  assert.deepEqual(x.proposal(), { sources: { labels: { ...policy.sources.labels, legend: '' } } });
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});

test('a single mismatched field retains its original text and inline error on open', async t => {
  const policy = { sources: { columns: 'wide' } };
  const schema = { properties: { sources: { properties: { columns: { type: 'integer', minimum: 1 } } } } };
  const x = await editor(t, policy, schema);
  const field = x.root.querySelector('input[data-pointer="/sources/columns"]').closest('.cfg-field');
  assert.equal(field.classList.contains('invalid'), true);
  assert.match(field.querySelector('.cfg-field-error').textContent, /expected integer/);
  assert.equal(field.querySelector('input').value, 'wide');
  assert.deepEqual(x.proposal(), policy);
  assert.deepEqual(x.state.policy, policy);
  assert.equal(x.saves(), 0);
});
