import test from 'node:test';
import assert from 'node:assert/strict';
import { browser, Element } from './coverage-dom-fixture.test.mjs';
import { workbench } from './local/workbench.js';
import { model } from './local/model.js';

const copy = value => structuredClone(value);
const row = (extra = {}) => ({ id: 'owned-1', name: 'OWNED_VALUE', value: 'synthetic-only', kind: 'Literal', provider: 'Local .env', resource: '', environment: 'development', group: 'Personal', profile: 'personal-local / age-local-v1', mode: 'local', custody: 'Local age', start: '2026-01-01T09:00', end: '2026-01-01T17:00', zone: 'UTC', origin: 'User override', inherited: '', override: true, required: true, resolution: 'none', revision: 'fixture-r1', ...extra });

function fixture(t, rows = [row()], extra = {}) {
  const env = browser(t, { hash: '#/workbench' }); const root = env.document.querySelector('#app');
  const state = { settings: copy(model.settings), collections: copy(model.collections), policy: copy(model.policy), context: 'development', workbench: { rows: copy(rows), selected: rows[0]?.id, context: 'development', group: 'All groups', log: [], generation: 3, savedAt: '', validated: false, fault: 'none', evaluation: '2026-01-01T10:00', ...extra } };
  const saves = []; const changes = []; const exports = [];
  const hooks = { save() { saves.push(copy(state)); }, changed(value) { changes.push(value); }, exportJSON(value, name) { exports.push({ value: copy(value), name }); } };
  workbench(root, state, hooks);
  const select = selector => { const node = root.querySelector(selector); assert.ok(node, `actual rendered ${selector}`); return node; };
  const action = (name, more = '') => name === 'row-save' ? env.event(select('#wb-row-form'), 'submit') : env.event(select(`[data-wb="${name}"]${more}`), 'click', { bubbles: true });
  const input = (name, value, type = 'input') => { const node = select(`[name="${name}"]`); node.type === 'checkbox' ? node.checked = value : node.value = value; env.event(node, type, { bubbles: true }); };
  return { ...env, blobs: env.exports, root, state, saves, changes, exports, select, action, input, message: () => select('#wb-message').textContent };
}

test('workbench seeds only synthetic rows and renders empty, locked and conflict provenance honestly', t => {
  const x = fixture(t); delete x.state.workbench; workbench(x.root, x.state, { save() {}, changed() {}, exportJSON() {} });
  assert.equal(x.state.workbench.rows.length, model.collections.variables.rows.length + 1);
  assert.ok(x.state.workbench.rows.some(value => value.origin === 'Conflicting group defaults'));
  assert.match(x.root.textContent, /no native\/provider execution|synthetic adapters/i);
  x.window.dispatchEvent({ type: 'pagehide' });
});

test('the workbench status filter composes with search and preserves the displayed draft', t => {
  const x = fixture(t, [
    row({ name: 'REGION_DEFAULT' }),
    row({ id: 'conflict', name: 'REGION_CONFLICT', origin: 'Conflicting group defaults' }),
    row({ id: 'locked', name: 'TIMEZONE', origin: 'Organization locked', inherited: 'UTC' }),
  ]);
  const saved = copy(x.state.workbench);
  const policy = copy(x.state.policy);
  const visibleNames = () => [...x.root.querySelectorAll('#wb-grid .wb-variable')].map(button => button.textContent);
  const filter = value => {
    const control = x.select('#wb-filter');
    control.value = value;
    x.event(control, 'change');
  };

  x.input('name', 'UNSAVED_REGION');
  filter('Conflicts');
  assert.deepEqual(visibleNames(), ['REGION_CONFLICT']);
  assert.equal(x.select('#wb-grid tbody .badge').textContent, 'Needs attention');
  assert.equal(x.select('input[name="name"]').value, 'UNSAVED_REGION');

  filter('Inherited locks');
  assert.deepEqual(visibleNames(), ['TIMEZONE']);
  assert.equal(x.select('#wb-grid tbody .badge').textContent, 'Locked');
  const search = x.select('#wb-search');
  search.value = 'region';
  x.event(search, 'input');
  assert.deepEqual(visibleNames(), []);
  assert.match(x.select('#wb-grid .empty').textContent, /adjust filters/);

  filter('All');
  assert.deepEqual(visibleNames(), ['REGION_DEFAULT', 'REGION_CONFLICT']);
  assert.equal(x.select('input[name="name"]').value, 'UNSAVED_REGION');
  assert.deepEqual(x.state.workbench, saved);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.saves, []);
});

test('changing preview time and adapter scenario saves only those settings while a row is unsaved', t => {
  const x = fixture(t);
  const initial = copy(x.state);
  const draft = x.select('input[name="name"]');
  x.input('name', 'UNSAVED_NAME');
  const draftChanges = [...x.changes];

  const time = x.select('#wb-evaluation');
  time.value = '2026-01-01T11:30';
  x.event(time, 'change', { bubbles: true });
  const afterTime = { ...initial, workbench: { ...initial.workbench, evaluation: time.value } };

  const scenario = x.select('#wb-fault');
  scenario.value = 'audit unavailable';
  x.event(scenario, 'change', { bubbles: true });
  const afterScenario = { ...afterTime, workbench: { ...afterTime.workbench, fault: scenario.value } };

  assert.deepEqual(x.saves, [afterTime, afterScenario]);
  assert.deepEqual(x.state, afterScenario);
  assert.equal(x.select('input[name="name"]'), draft);
  assert.equal(draft.value, 'UNSAVED_NAME');
  assert.deepEqual(x.changes, draftChanges);
  assert.deepEqual(x.sources, []);
  assert.deepEqual(x.writes, []);
});

test('clearing the UTC preview distinguishes a blank time from a time outside the preview window', t => {
  const x = fixture(t);
  const { generation, rows } = copy(x.state.workbench);
  const policy = copy(x.state.policy);
  const preview = value => {
    const input = x.select('#wb-evaluation');
    assert.equal(input.type, 'datetime-local');
    input.value = value;
    x.event(input, 'change', { bubbles: true });
    x.action('apply');
    assert.equal(x.select('#wb-message').getAttribute('role'), 'status');
    assert.equal(x.state.workbench.generation, generation);
    assert.equal(x.select('#wb-evaluation').value, value);
  };

  preview('');
  assert.equal(x.message(), 'Select a valid preview time in UTC.');
  preview('2026-01-01T08:59');
  assert.equal(x.message(), 'Outside availability window at preview time: OWNED_VALUE');
  assert.deepEqual(x.state.workbench.rows, rows);
  assert.deepEqual(x.state.policy, policy);
  assert.deepEqual(x.sources, []);
  assert.deepEqual(x.writes, []);
});

test('the disabled inspector form cannot persist a locked row', t => {
  const x = fixture(t, [row({ origin: 'Organization locked', inherited: 'retained label' }), row({ id: 'editable', name: 'EDITABLE_VALUE' })]);
  const saved = copy(x.state.workbench.rows);
  const submit = () => x.select('.wb-inspector-actions button');
  assert.equal(submit().disabled, true);
  assert.equal(x.select('[data-wb="delete"]').disabled, true);
  assert.equal(x.select('.wb-valid').textContent, 'Row checks pass · full native checks remain separate');
  const initialMessage = x.message();
  x.action('row-save');
  assert.equal(x.select('.wb-inspector h2').textContent, 'OWNED_VALUE');
  assert.equal(x.message(), initialMessage);
  assert.deepEqual(x.saves, []);

  x.action('select', '[data-id="editable"]');
  assert.equal(submit().disabled, false);
  x.input('name', 'invalid label');
  x.action('row-save');
  assert.match(x.message(), /invalid variable name/);
  assert.deepEqual(x.state.workbench.rows, saved);
  assert.deepEqual(x.saves, []);

  x.input('name', 'RENAMED_PREVIEW');
  x.action('row-save');
  assert.equal(x.select('.wb-inspector h2').textContent, 'RENAMED_PREVIEW');
  assert.deepEqual(x.state.workbench.rows, [saved[0], { ...saved[1], name: 'RENAMED_PREVIEW' }]);
  assert.equal(x.saves.length, 1);
  assert.deepEqual(x.saves[0].policy, model.policy);
  assert.deepEqual(x.sources, []);
});

test('the skip link focuses the variable table and a group filter preserves declarations', t => {
  const x = fixture(t, [
    row({ name: 'PERSONAL_FIXTURE' }),
    row({ id: 'engineering', name: 'ENGINEERING_FIXTURE', group: 'Engineering' }),
  ]);
  const saved = copy(x.state.workbench.rows);
  const skip = x.event(x.select('a.skip'), 'click', { bubbles: true });
  assert.equal(skip.defaultPrevented, true);
  assert.equal(x.document.activeElement, x.select('#wb-grid'));
  assert.equal(x.location.hash, '#/workbench');

  const group = x.select('#wb-group');
  group.value = 'Engineering';
  x.event(group, 'change');
  const visible = x.select('#wb-grid tbody');
  assert.equal(visible.children.length, 1);
  assert.match(visible.textContent, /ENGINEERING_FIXTURE/);
  assert.doesNotMatch(visible.textContent, /PERSONAL_FIXTURE/);
  x.action('select', '[data-id="engineering"]');
  x.input('required', false, 'change');
  x.action('tab', '[data-tab="window"]');
  x.action('tab', '[data-tab="value"]');
  assert.equal(x.select('input[name="required"]').checked, false);
  assert.deepEqual(x.state.workbench.rows, saved);
  x.action('discard');
  assert.equal(x.select('input[name="required"]').checked, true);
  assert.deepEqual(x.saves, []);
});

test('the inheritance inspector distinguishes unresolved and locked values without revealing either', t => {
  const x = fixture(t, [
    row({ name: 'UNRESOLVED_FIXTURE', origin: 'Conflicting group defaults', resolution: 'none' }),
    row({ id: 'locked', name: 'LOCKED_FIXTURE', origin: 'Organization locked', inherited: 'SYNTHETIC_PARENT_VALUE' }),
  ]);
  const before = copy(x.state.workbench.rows);
  x.action('tab', '[data-tab="inherit"]');
  assert.equal(x.select('.wb-effective code').textContent, 'CONFLICT — no effective value');
  assert.ok(x.select('select[name="resolution"]'));

  x.action('select', '[data-id="locked"]');
  x.action('tab', '[data-tab="inherit"]');
  const inspector = x.select('.wb-inspector');
  assert.match(inspector.textContent, /Locked · demo-r1/);
  assert.equal(inspector.querySelector('fieldset').disabled, true);
  assert.equal(inspector.querySelector('.wb-effective code').textContent, '••••••••');
  assert.doesNotMatch(inspector.textContent, /SYNTHETIC_PARENT_VALUE/);
  assert.deepEqual(x.state.workbench.rows, before);
});

test('the restored workspace reports its save time and does not invent missing provenance', t => {
  const savedAt = '2026-01-01T11:00:00.000Z';
  const x = fixture(t, [row({ revision: undefined })], { savedAt });
  const status = x.select('#wb-message');
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.textContent, `Saved locally ${savedAt}`);

  x.action('tab', '[data-tab="inherit"]');
  const inspector = x.select('.wb-inspector');
  assert.equal(inspector.querySelector('.wb-effective code').textContent, '••••••••');
  assert.match(inspector.textContent, /Inherited value: No scalar inherited/);
  assert.equal(inspector.querySelectorAll('.wb-provenance dd').at(-1).textContent.trim(), '· local simulation');
  assert.deepEqual(x.saves, []);
});

test('opening an empty context and returning restores the first visible saved row', t => {
  const x = fixture(t, [row({ name: 'DEVELOPMENT_FIXTURE' })], { validated: true });
  const before = copy(x.state.workbench.rows);
  const switchTo = context => {
    const select = x.select('#wb-context');
    select.value = context;
    x.event(select, 'change');
  };

  switchTo('staging');
  assert.equal(x.select('.wb-inspector h2').textContent, 'No variable selected');
  assert.equal(x.state.workbench.selected, undefined);

  switchTo('development');
  assert.equal(x.select('.wb-inspector h2').textContent, 'DEVELOPMENT_FIXTURE');
  assert.equal(x.select('tr.selected .wb-variable').textContent, 'DEVELOPMENT_FIXTURE');
  assert.equal(x.state.workbench.selected, 'owned-1');
  assert.equal(x.state.workbench.validated, false);
  assert.deepEqual(x.state.workbench.rows, before);
  assert.deepEqual(x.saves.map(snapshot => snapshot.context), ['staging', 'development']);
});

test('Availability shows a DST gap and preserves the lock on a valid inherited window', t => {
  const x = fixture(t, [
    row({ start: '2026-03-08T02:30', end: '2026-03-08T04:00', zone: 'America/New_York' }),
    row({ id: 'locked', name: 'LOCKED_WINDOW', origin: 'Organization locked', inherited: 'inherited-fixture', zone: 'Europe/London' }),
  ]);
  const showAvailability = () => x.action('tab', '[data-tab="window"]');

  showAvailability();
  assert.match(x.select('fieldset p.error').textContent, /does not exist.*DST gap/);
  assert.equal(x.root.querySelector('.wb-window-utc'), null);

  x.action('select', '[data-id="locked"]');
  assert.equal(x.select('#wb-row-form fieldset').disabled, true);
  showAvailability();
  assert.equal(x.select('#wb-row-form fieldset').disabled, true);
  assert.equal(x.select('select[name="zone"]').value, 'Europe/London');
  assert.equal(x.select('.wb-window-utc').textContent, 'UTC: 2026-01-01T09:00 → 2026-01-01T17:00');
  assert.deepEqual(x.saves, []);
});

test('Availability lazily discovers and reuses the supported browser time zones', t => {
  const enumerate = t.mock.method(Intl, 'supportedValuesOf');
  const x = fixture(t);
  assert.equal(enumerate.mock.callCount(), 0);
  x.action('tab', '[data-tab="window"]');
  const zone = () => x.select('select[name="zone"]');
  assert.equal(zone().options[0].value, 'UTC');
  assert.ok(zone().options.some(option => option.value === 'Asia/Tokyo'));
  assert.equal(enumerate.mock.callCount(), 1);
  x.input('zone', 'Asia/Tokyo', 'change');
  assert.equal(zone().value, 'Asia/Tokyo');
  assert.equal(enumerate.mock.callCount(), 1);
});

test('Availability can switch between UTC and Tokyo without Intl time-zone enumeration', t => {
  const x = fixture(t);
  const enumeration = Object.getOwnPropertyDescriptor(Intl, 'supportedValuesOf');
  try {
    delete Intl.supportedValuesOf;
    x.action('tab', '[data-tab="window"]');
  } finally {
    if (enumeration) Object.defineProperty(Intl, 'supportedValuesOf', enumeration);
  }

  const savedRows = copy(x.state.workbench.rows);
  const zone = () => x.select('select[name="zone"]');
  assert.deepEqual(zone().options.map(option => option.value), [
    'UTC', 'Australia/Melbourne', 'America/Los_Angeles', 'Europe/London', 'Asia/Tokyo',
  ]);
  assert.equal(zone().value, 'UTC');
  assert.equal(x.select('.wb-window-utc').textContent, 'UTC: 2026-01-01T09:00 → 2026-01-01T17:00');

  x.input('zone', 'Asia/Tokyo', 'change');
  assert.equal(zone().value, 'Asia/Tokyo');
  assert.equal(zone().options.length, 5);
  assert.equal(x.select('.wb-window-utc').textContent, 'UTC: 2026-01-01T00:00 → 2026-01-01T08:00');
  assert.deepEqual(x.state.workbench.rows, savedRows);
  assert.deepEqual(x.saves, []);
});

test('late input bubbling from replaced inspector controls leaves the current row and focus intact', t => {
  const x = fixture(t, [row(), row({ id: 'second', name: 'SECOND_LABEL' })]);
  const rows = copy(x.state.workbench.rows);
  x.action('tab', '[data-tab="window"]');
  const oldZone = x.select('select[name="zone"]');
  x.action('tab', '[data-tab="value"]');
  const oldName = x.select('input[name="name"]');
  x.action('select', '[data-id="second"]');
  const name = x.select('input[name="name"]');
  name.focus();
  assert.equal(oldName.isConnected, false);
  assert.equal(oldZone.isConnected, false);

  const changes = [...x.changes];
  oldName.value = 'LATE_LABEL';
  x.event(oldName, 'input', { bubbles: true });
  oldZone.value = 'Asia/Tokyo';
  x.event(oldZone, 'change', { bubbles: true });
  assert.deepEqual(x.changes, changes);
  assert.ok(x.select('input[name="name"]') === name);
  assert.ok(x.document.activeElement === name);
  assert.equal(name.value, 'SECOND_LABEL');
  assert.deepEqual(x.state.workbench.rows, rows);
  assert.deepEqual(x.saves, []);

  x.input('name', 'CURRENT_DRAFT');
  assert.deepEqual(x.changes, [...changes, true]);
  assert.equal(name.value, 'CURRENT_DRAFT');
  assert.deepEqual(x.state.workbench.rows, rows);
});

test('starting with an empty variables collection selects the only demonstration row', t => {
  const x = fixture(t);
  delete x.state.workbench;
  delete x.state.context;
  x.state.collections.variables.rows = [];
  workbench(x.root, x.state, { save: assert.fail, changed: assert.fail });

  assert.equal(x.select('#wb-context').value, 'development');
  assert.equal(x.select('#wb-grid tbody').children.length, 1);
  assert.equal(x.select('tr.selected .wb-variable').textContent, 'SERVICE_REGION');
  assert.equal(x.select('.wb-inspector h2').textContent, 'SERVICE_REGION');
  assert.equal(x.select('#wb-grid .wb-masked').textContent, '— conflict —');
});

test('discarding a new row and deleting the last saved row each clear the inspector', t => {
  const x = fixture(t);
  const before = copy(x.state.workbench.rows);
  x.action('add');
  assert.equal(x.document.activeElement, x.select('input[name="name"]'));
  x.select('[data-wb="delete"]').click();
  assert.equal(x.select('#wb-dialog').hasAttribute('open'), false);
  x.action('discard');
  assert.equal(x.select('.wb-inspector h2').textContent, 'No variable selected');
  assert.deepEqual(x.state.workbench.rows, before);
  assert.deepEqual(x.saves, []);

  x.action('select', '[data-id="owned-1"]');
  x.action('delete');
  assert.equal(x.select('#wb-dialog-title').textContent, 'Delete local variable?');
  x.select('#wb-confirm input').checked = true;
  x.event(x.select('#wb-confirm'), 'submit');
  assert.equal(x.select('.wb-inspector h2').textContent, 'No variable selected');
  assert.match(x.select('#wb-grid .empty').textContent, /No variables in this view/);
  assert.deepEqual(x.saves.map(snapshot => snapshot.workbench.rows), [[]]);
});

test('every reachable validation denial preserves the prior complete generation and native policy', t => {
  const cases = [
    [{ name: 'bad-name' }, /invalid variable name/], [{ name: '' }, /invalid variable name/],
    [{ value: '' }, /required value is empty/], [{ kind: 'Provider reference', resource: ' ' }, /exact provider resource/],
    [{ profile: 'unknown' }, /unknown key profile/], [{ provider: 'unknown' }, /unsupported provider/],
    [{ mode: 'unknown' }, /unsupported provider/], [{ custody: 'unknown' }, /unsupported custody/],
    [{ custody: 'HSM required' }, /stronger custody unavailable/], [{ custody: 'Independent KMS required' }, /stronger custody unavailable/],
    [{ mode: 'hybrid', fallback: false }, /explicit availability-only/], [{ start: 'bad' }, /complete date and time/],
    [{ start: '2026-02-30T09:00' }, /Invalid calendar date/], [{ end: '2026-01-01T08:00' }, /end must follow/],
    [{ start: '2026-03-08T02:30', end: '2026-03-08T04:00', zone: 'America/New_York' }, /does not exist/],
    [{ start: '2026-11-01T01:30', end: '2026-11-01T04:00', zone: 'America/New_York' }, /ambiguous/],
    [{ zone: 'not-a-time-zone' }, /time zone/i], [{ origin: 'Conflicting group defaults' }, /no approved resolution/],
  ];
  const x = fixture(t); const policy = copy(x.state.policy);
  for (const [change, expected] of cases) {
    x.state.workbench.rows = [row(change)]; workbench(x.root, x.state, { save() {}, changed() {}, exportJSON() {} });
    x.action('apply'); assert.match(x.message(), expected); assert.equal(x.state.workbench.generation, 3); assert.deepEqual(x.state.policy, policy);
  }
  x.state.workbench.rows = [row(), row({ id: 'owned-2', name: 'owned_value' })]; workbench(x.root, x.state, { save() {}, changed() {}, exportJSON() {} });
  x.action('validate'); assert.match(x.message(), /duplicate name/);
  x.state.workbench.rows = []; workbench(x.root, x.state, { save() {}, changed() {}, exportJSON() {} }); x.action('apply'); assert.match(x.message(), /at least one/); assert.match(x.root.textContent, /No variable selected/);
});

test('masking, inheritance, conflict resolution and keyboard tabs preserve values without disclosure effects', t => {
  const x = fixture(t, [row({ origin: 'User override', inherited: '<owned-inherited>', override: false }), row({ id: 'conflict', name: 'REGION', origin: 'Conflicting group defaults', resolution: 'approved-demo-au' }), row({ id: 'locked', name: 'LOCKED', origin: 'Organization locked', inherited: 'retained' })]);
  assert.equal(x.select('[name="value"]').type, 'password'); x.action('reveal'); assert.equal(x.select('[name="value"]').type, 'text');
  x.action('tab', '[data-tab="inherit"]'); assert.match(x.root.textContent, /<owned-inherited>/); assert.equal(x.root.querySelector('script'), null);
  x.event(x.select('.wb-tabs'), 'keydown', { key: 'End' }); assert.equal(x.select('[role=tab][aria-selected=true]').dataset.tab, 'inherit');
  for (const key of ['Home', 'ArrowRight', 'ArrowLeft', 'ignored']) x.event(x.select('.wb-tabs'), 'keydown', { key });
  x.action('select', '[data-id="conflict"]'); x.action('tab', '[data-tab="inherit"]'); assert.match(x.root.textContent, /au-east/);
  x.input('resolution', 'approved-demo-eu', 'change'); x.action('row-save'); assert.equal(x.state.workbench.rows[1].resolution, 'approved-demo-eu'); x.action('select', '[data-id="locked"]'); assert.equal(x.root.querySelector('fieldset').disabled, true);
});

test('row draft guards cover selection, navigation, context, group, import, save and apply until discard', t => {
  const x = fixture(t, [row(), row({ id: 'second', name: 'SECOND' })]); x.input('value', 'changed');
  for (const name of ['add', 'select', 'import', 'save', 'apply']) { x.action(name, name === 'select' ? '[data-id="second"]' : ''); assert.match(x.message(), /Save|save|Unsaved/); }
  const context = x.select('#wb-context'); context.value = 'staging'; x.event(context, 'change'); assert.equal(x.state.workbench.context, 'development');
  const group = x.select('#wb-group'); group.value = 'Engineering'; x.event(group, 'change'); assert.equal(x.state.workbench.group, 'All groups');
  const link = x.select('a[href="#/sources"]'); assert.equal(x.event(link, 'click', { bubbles: true }).defaultPrevented, true);
  x.action('discard'); assert.equal(x.state.workbench.rows[0].value, 'synthetic-only');
  const cleanContext = x.select('#wb-context'); cleanContext.value = 'staging'; x.event(cleanContext, 'change'); assert.equal(x.state.workbench.generation, 0); assert.match(x.root.textContent, /No variables in this view/);
});

test('add/save/delete/reset and filters operate only on owned browser rows, retaining native policy', t => {
  const x = fixture(t); const policy = copy(x.state.policy); x.action('add');
  x.action('row-save'); assert.match(x.message(), /invalid variable name/); x.input('name', 'NEW_VALUE'); x.input('value', 'synthetic-new'); x.action('row-save');
  assert.equal(x.state.workbench.rows.length, 2); assert.equal(x.state.workbench.rows[1].name, 'NEW_VALUE'); assert.ok(x.saves.length);
  const search = x.select('#wb-search'); search.value = 'NEW_'; x.event(search, 'input'); assert.equal(x.root.querySelectorAll('tr.selected').length, 1);
  x.action('delete'); x.event(x.select('#wb-confirm'), 'submit'); assert.equal(x.state.workbench.rows.length, 1); assert.deepEqual(x.state.policy, policy);
  x.action('save'); assert.ok(x.state.workbench.savedAt); x.action('reset'); x.event(x.select('#wb-confirm'), 'submit'); assert.deepEqual(x.state.policy, policy); assert.equal(x.state.workbench.generation, 0);
});

test('required windows, denied adapters and availability-only fallback never partially advance generation', t => {
  const x = fixture(t, [row({ mode: 'hybrid', fallback: true })]); x.action('validate'); assert.equal(x.state.workbench.validated, true);
  for (const evaluation of ['invalid', '2026-01-01T08:59', '2026-01-01T17:00']) { x.state.workbench.evaluation = evaluation; x.action('run'); assert.equal(x.state.workbench.generation, 3); assert.match(x.message(), /preview time|availability window/); }
  x.state.workbench.evaluation = '2026-01-01T10:00';
  for (const fault of ['access denied', 'audit unavailable', 'malformed source']) { x.state.workbench.fault = fault; x.action('apply'); assert.equal(x.state.workbench.generation, 3); assert.match(x.message(), /Previous complete generation preserved/); }
  x.state.workbench.fault = 'source unavailable'; x.action('apply'); assert.equal(x.state.workbench.generation, 4); assert.match(x.state.workbench.log.join(' '), /availability-only snapshot/);
  x.state.workbench.fault = 'none'; x.action('run'); assert.equal(x.state.workbench.generation, 5); assert.match(x.message(), /No actual workload/);
});

test('all malformed .env and backup imports reject atomically; valid imports preserve literal and policy fidelity', t => {
  const x = fixture(t); const before = copy(x.state.workbench.rows); const policy = copy(x.state.policy);
  const invalid = ['# only comment', 'not a declaration', 'OWNED_VALUE=duplicate', 'GOOD=x\nGOOD=y', 'QUOTED="broken', 'ZERO=\0', 'BIG=' + 'x'.repeat(4097), ' '.repeat(65537), '{"format":"wrong"}', '{"format":"cq-workbench-demo-v1","configuration":{"rows":[null]}}'];
  for (const text of invalid) { x.action('import'); x.select('#wb-env-text').value = text; x.event(x.select('#wb-import'), 'submit'); assert.ok(x.select('#wb-import-error').textContent); assert.deepEqual(x.state.workbench.rows, before); x.action('close'); }
  x.action('import'); x.select('#wb-env-text').value = '# public fixture\nexport FIRST="$(not-executed)"\nSECOND=\'raw<text>\'\n'; x.event(x.select('#wb-import'), 'submit');
  assert.equal(x.state.workbench.rows.length, 3); assert.equal(x.state.workbench.rows[1].value, '$(not-executed)'); assert.equal(x.state.workbench.rows[2].value, 'raw<text>'); assert.deepEqual(x.state.policy, policy);
  const backup = { format: 'cq-workbench-demo-v1', configuration: copy(x.state.workbench), nativePolicy: { ignored: true } };
  for (const change of [value => { value.configuration.rows[0].required = 'yes'; }, value => { value.configuration.rows.push(copy(value.configuration.rows[0])); }, value => { value.configuration.context = 1; }, value => { value.configuration.log = [null]; }, value => { value.configuration.generation = null; }]) {
    const invalidBackup = copy(backup); change(invalidBackup); const rows = copy(x.state.workbench.rows); x.action('import'); x.select('#wb-env-text').value = JSON.stringify(invalidBackup); x.event(x.select('#wb-import'), 'submit'); assert.deepEqual(x.state.workbench.rows, rows); assert.ok(x.select('#wb-import-error').textContent); x.action('close');
  }
  backup.configuration.rows = [row({ name: 'RESTORED', zone: 'UTC', origin: 'Retained provenance' })]; backup.configuration.selected = 'missing'; x.action('import'); x.select('#wb-env-text').value = JSON.stringify(backup); x.event(x.select('#wb-import'), 'submit'); assert.equal(x.state.workbench.rows[0].name, 'RESTORED'); assert.deepEqual(x.state.policy, policy);
});

test('restoring an empty workspace clears the previous selection and keeps native policy separate', t => {
  const x = fixture(t);
  const policy = copy(x.state.policy);
  const configuration = { ...x.state.workbench, rows: [], selected: 'missing' };
  x.action('import');
  x.select('#wb-env-text').value = JSON.stringify({ format: 'cq-workbench-demo-v1', configuration });
  x.event(x.select('#wb-import'), 'submit');

  assert.match(x.message(), /Workbench JSON restored locally/);
  assert.equal(x.select('.wb-inspector h2').textContent, 'No variable selected');
  assert.match(x.select('#wb-grid .empty').textContent, /No variables in this view/);
  assert.equal(x.root.querySelector('#wb-grid tr.selected'), null);
  assert.deepEqual(x.saves.map(snapshot => snapshot.workbench.rows), [[]]);
  assert.deepEqual(x.state.policy, policy);
});

test('explicit local file/export controls have byte limits and preserve full-vs-env policy distinctions', async t => {
  const x = fixture(t); x.action('import'); const file = x.select('#wb-env-file');
  await file.onchange({ target: { files: [] } }); await file.onchange({ target: { files: [{ size: 65537 }] } }); assert.match(x.select('#wb-import-error').textContent, /64 KiB/);
  const before = copy(x.state.workbench); x.select('#wb-env-text').value = 'RETAIN_DRAFT'; await file.onchange({ target: { files: [{ size: 1, text: async () => { throw Error('PRIVATE_FILE_DATA'); } }] } }); assert.match(x.select('#wb-import-error').textContent, /could not be read/); assert.ok(!x.root.textContent.includes('PRIVATE_FILE_DATA')); assert.equal(x.select('#wb-env-text').value, 'RETAIN_DRAFT'); assert.deepEqual(x.state.workbench, before);
  let resolveOld; const old = file.onchange({ target: { files: [{ size: 1, text: () => new Promise(resolve => { resolveOld = resolve; }) }] } });
  await file.onchange({ target: { files: [{ size: 12, text: async () => 'FILE=literal' }] } }); resolveOld('STALE=never'); await old; assert.equal(x.select('#wb-env-text').value, 'FILE=literal'); x.action('close');
  x.action('export'); x.event(x.select('#wb-export'), 'submit'); assert.equal(x.exports[0].name, 'cq-workbench-local.json'); assert.deepEqual(x.exports[0].value.nativePolicy, x.state.policy);
  x.action('export'); x.select('[name=format]').value = 'env'; x.event(x.select('#wb-export'), 'submit'); assert.equal(await x.blobs[0].text(), 'OWNED_VALUE="synthetic-only"\n'); assert.equal(x.exports.length, 1);
  assert.equal(x.exports.length, 1); assert.equal(x.revoked.length, 0); await x.advance(1000); assert.equal(x.revoked.length, 1);
});

test('new file selection, cancellation and replaced import dialogs invalidate old successes and failures', async t => {
  const x = fixture(t); const before = copy(x.state.workbench);
  for (const fail of [false, true]) {
    x.action('import'); const input = x.select('#wb-env-file'); let resolve, reject;
    const old = input.onchange({ target: { files: [{ size: 1, text: () => new Promise((a, b) => { resolve = a; reject = b; }) }] } });
    x.action('close'); x.action('import'); x.select('#wb-env-text').value = 'NEW_OWNED_DRAFT'; fail ? reject(Error('PRIVATE_STALE_FILE')) : resolve('STALE=do-not-copy'); await old;
    assert.equal(x.select('#wb-env-text').value, 'NEW_OWNED_DRAFT'); assert.equal(x.select('#wb-import-error').textContent, ''); x.action('close');
  }
  x.action('import'); const file = x.select('#wb-env-file'); let reject; const old = file.onchange({ target: { files: [{ size: 1, text: () => new Promise((_, b) => { reject = b; }) }] } }); await file.onchange({ target: { files: [] } }); reject(Error('PRIVATE_CANCELLED_FILE')); await old; assert.equal(x.select('#wb-import-error').textContent, ''); assert.deepEqual(x.state.workbench, before);
});
