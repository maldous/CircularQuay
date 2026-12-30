import { parseDocument, shape, validate, referenceErrors, schemaInventory, documentsEqual, reindexArrayInputs, publicHelpPointer } from './schema-tools.js';
import { brandMarkup, escapeHTML as h } from '../ui.js';
const clone = value => JSON.parse(JSON.stringify(value));
const encode = key => key.replace(/~/g, '~0').replace(/\//g, '~1');
const keys = pointer => pointer ? pointer.slice(1).split('/').map(k => k.replace(/~1/g, '/').replace(/~0/g, '~')) : [];
const hasOwn = (value, key) => value !== null && typeof value === 'object' && Object.hasOwn(value, key);
const ownValue = (value, key) => hasOwn(value, key) ? value[key] : undefined;
const getAtParts = (document, parts) => parts.reduce(ownValue, document);
export function readOwnPointer(document, pointer) {
  return getAtParts(document, keys(pointer));
}

export function resolveOwnPointerParent(document, pointer) {
  const parts = keys(pointer);
  const key = parts.pop();
  const target = getAtParts(document, parts);
  if (key === undefined || target === null || typeof target !== 'object') {
    throw new Error('The selected configuration path is no longer an own object path.');
  }
  return { parts, key, target };
}

const isMaskedPointer = pointer => /(?:token|password|secret|private|value)(?:$|\/)/i.test(pointer) && !/(?:token_file|identity_file|allow_|\/bindings\/)/.test(pointer);
const label = key => key.replace(/_/g, ' ');
const groups = { version: 'Version', sources: 'Providers & sources', workloads: 'Workloads, bindings & delivery', grants: 'Authorization grants', mcp: 'MCP identity & access', repository: 'Signed repository & startup', composition: 'Includes, overrides & locks', observability: 'Telemetry & diagnostics', updates: 'Release awareness' };
let schemaPromise;
async function loadSchema() {
  // Concurrent views share one read. Only a successful schema stays cached,
  // so a later visit can recover without discarding the in-memory draft.
  schemaPromise ||= fetch('/local/policy-schema.json').then(response => {
    if (!response.ok) throw new Error('Bundled schema unavailable');
    return response.json();
  }).catch(error => {
    schemaPromise = undefined;
    throw error;
  });
  return schemaPromise;
}

// Unknown roots are intentionally retained in drafts. This boundary produces the
// complete sidebar markup, so both the key and derived label must be escaped.
export function sidebarSections(document) {
  return { ...groups, ...Object.fromEntries(Object.keys(document).filter(key => !Object.hasOwn(groups, key)).map(key => [key, `Unsupported: ${key}`])) };
}

const sectionClusters = [
  ['Sources', ['sources']], ['Workloads', ['workloads']],
  ['Access', ['grants', 'mcp']],
  ['Advanced configuration', ['version', 'repository', 'composition', 'observability', 'updates']],
];
function clusteredSections(sections) {
  return [...sectionClusters, ['Unsupported fields', Object.keys(sections).filter(key => !Object.hasOwn(groups, key))]]
    .map(([name, keys]) => [name, keys.filter(key => Object.hasOwn(sections, key))]).filter(([, keys]) => keys.length);
}
export function sidebarNavigationMarkup(sections, document, section) {
  return clusteredSections(sections).map(([name, keys]) => {
    const buttons = keys.map(key => `<button data-cfg="section" data-section="${h(key)}" ${section === key ? 'aria-current="page"' : ''}>${h(sections[key])}<small>${Object.hasOwn(document, key) ? 'configured' : 'absent'}</small></button>`).join('');
    return name === 'Advanced configuration' ? `<details class="cfg-nav-advanced" ${keys.includes(section) ? 'open' : ''}><summary>${h(name)}</summary>${buttons}</details>` : `<div class="cfg-nav-cluster"><p>${h(name)}</p>${buttons}</div>`;
  }).join('');
}
export function sidebarSelectorMarkup(sections, section) {
  return clusteredSections(sections).map(([name, keys]) => `<optgroup label="${h(name)}">${keys.map(key => `<option value="${h(key)}" ${section === key ? 'selected' : ''}>${h(sections[key])}</option>`).join('')}</optgroup>`).join('');
}
const fieldCategories = [
  ['Connection & location', ['endpoint', 'account', 'region', 'project', 'environment', 'namespace', 'mount', 'path']],
  ['Identity & custody', ['identity', 'token_file', 'profile']],
  ['Resource selection', ['resources', 'vault_allowlist', 'vault_keys']],
];
function fieldOptions(missing) {
  const assigned = new Set(fieldCategories.flatMap(([, fields]) => fields));
  return [...fieldCategories, ['Other settings', missing.filter(key => !assigned.has(key))]]
    .map(([name, fields]) => [name, fields.filter(key => missing.includes(key))]).filter(([, fields]) => fields.length)
    .map(([name, fields]) => `<optgroup label="${h(name)}">${fields.map(key => `<option value="${h(key)}">${h(label(key))}</option>`).join('')}</optgroup>`).join('');
}

function valueOptions(values, value, pointer) {
  const option = item => `<option value="${h(item)}" ${item === value ? 'selected' : ''}>${h(item)}</option>`;
  if (!/^\/sources\/[^/]+\/type$/.test(pointer)) return values.map(option).join('');
  const categories = [
    ['Local files', ['sops', 'json', 'env']],
    ['Self-hosted vaults', ['openbao', 'vault']],
    ['Cloud providers', ['aws-sm', 'aws-ssm', 'azure', 'gcp']],
  ];
  const assigned = new Set(categories.flatMap(([, items]) => items));
  return [...categories, ['Other providers', values.filter(item => !assigned.has(item))]]
    .map(([name, items]) => [name, items.filter(item => values.includes(item))]).filter(([, items]) => items.length)
    .map(([name, items]) => `<optgroup label="${h(name)}">${items.map(option).join('')}</optgroup>`).join('');
}

export async function fetchExampleDocument(fetcher = fetch) {
  const response = await fetcher('/local/linux-example.json');
  if (!response.ok) throw new Error('The bundled example is unavailable.');
  return response.text();
}

export async function performConfigurationAction(run, reportFailure) {
  try {
    await run();
  } catch {
    // Failures may contain local file details or values. Keep diagnostics local
    // and generic without replacing the editor document or reporting payloads.
    reportFailure('The local configuration action could not complete. Your current document remains available; no native operation was started.');
  }
}

function onConfigurationRoute(root) {
  return root.isConnected && location.hash.replace(/^#\//, '').split('/')[0] === 'configuration';
}

function ownsConfigurationView(root, view) {
  return onConfigurationRoute(root) && root.children[0] === view;
}

export async function configuration(root, state, hooks) {
  root.innerHTML = '<main data-cfg-loading><h1>Complete configuration</h1><p role="status">Loading the bundled local schema…</p></main>';
  const loading = root.querySelector('[data-cfg-loading]');
  return loadSchema().then(schema => {
    if (ownsConfigurationView(root, loading)) mountEditor(root, state, hooks, schema, loading);
  }, () => {
    if (ownsConfigurationView(root, loading)) {
      root.innerHTML = '<main><h1>Schema unavailable</h1><p>Return to the workbench and reopen Configuration to keep your draft. Reload the page to try again only after saving your work.</p><a href="#/workbench">Back to workbench</a></main>';
    }
  });
}

function mountEditor(root, state, hooks, schema, loading) {
  // The untouched source and editable proposal remain separate. Absent/false/
  // empty/null values are never materialized or removed merely by rendering.
  const saved = state.nativeEditor;
  let original = clone(saved?.original || state.policy);
  let document = clone(saved?.document || state.policy);
  let section = 'sources';
  let search = '';
  let errors = [];
  let message = documentsEqual(document, state.policy) ? 'Choose a source to edit, or load the example to explore the complete document.' : 'Editing a retained document that differs from the saved policy. Load saved policy explicitly to replace this editor document; no draft is silently discarded.';
  let dirty = false;
  let removalUndo = null;
  const invalidControls = new Map();
  let showAbsent = false;
  let moreActionsOpen = false;
  let replacementRevision = 0;
  let editorView = loading;
  let openPaths = new Set(['/sources', '/workloads', '/mcp', '/observability', '/repository', '/composition', '/grants', '/updates']);
  const notify = text => { message = text; render(); };
  const check = () => {
    errors = validate(document, schema);
    if (!errors.length) errors.push(...referenceErrors(document));
    for (const pointer of invalidControls.keys()) errors.push(`${pointer}: enter a finite JSON number; unsaved input retained`);
    return errors;
  };
  const change = () => {
    replacementRevision++;
    removalUndo = null;
    dirty = true;
    hooks.changed(true);
    check();
  };
  const clearInvalidInputs = pointer => {
    for (const path of invalidControls.keys()) if (path === pointer || path.startsWith(pointer + '/')) invalidControls.delete(path);
  };
  const update = (pointer, value) => {
    const { target, key } = resolveOwnPointerParent(document, pointer);
    clearInvalidInputs(pointer);
    Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: true });
    change();
  };
  const remove = pointer => {
    const { parts, target, key } = resolveOwnPointerParent(document, pointer);
    if (Array.isArray(target)) {
      const removedIndex = Number(key);
      target.splice(removedIndex, 1);
      const parent = '/' + parts.map(encode).join('/');
      reindexArrayInputs(invalidControls, parent, index => index === removedIndex ? null : index > removedIndex ? index - 1 : index);
    } else {
      clearInvalidInputs(pointer);
      delete target[key];
    }
    change();
  };
  const findSchema = pointer => {
    let s = schema; let node = document;
    for (const key of keys(pointer)) {
      const f = shape(s, schema);
      s = Array.isArray(node) ? f.items || {} : hasOwn(f.properties, key) ? f.properties[key] : Object.hasOwn(f, 'additionalProperties') ? f.additionalProperties : {};
      node = ownValue(node, key);
    }
    return s;
  };
  function defaultValue(s) {
    const f = shape(s, schema);
    if (Object.hasOwn(f, 'const')) return clone(f.const);
    if (f.enum) return clone(f.enum[0]);
    if (f.type === 'object' || Object.keys(f.properties).length) return {};
    switch (f.type) {
      case 'array': return [];
      case 'boolean': return false;
      case 'integer':
      case 'number': return f.minimum ?? 0;
      default: return '';
    }
  }
  function typeControl(s, actual, pointer) {
    if (!s.type && !s.enum && !Object.hasOwn(s, 'const')) {
      return `<label class="cfg-type-label">Explicit value type<select data-change-type="${h(pointer)}">${['string', 'number', 'boolean', 'object', 'array', 'null'].map(type => `<option ${actual === type ? 'selected' : ''}>${type}</option>`).join('')}</select></label>`;
    }
    const inputType = s.type === 'integer' ? 'number' : s.type;
    if (actual === 'null' || !inputType || inputType === actual) return '';
    return `<button type="button" class="quiet small-button" data-cfg="replace-null" data-pointer="${h(pointer)}">Use schema type</button>`;
  }
  function leafControl(value, s, pointer, actual, attrs, sensitive) {
    if (actual === 'null') return `<p>Explicit null preserved; invalid where the schema disallows it.</p><button class="quiet" data-cfg="replace-null" data-pointer="${h(pointer)}">Replace null</button>`;
    const referenceOptions = /\/bindings\/\d+\/source$/.test(pointer) ? Object.keys(document.sources || {}) : /^\/grants\/\d+\/workload$/.test(pointer) ? Object.keys(document.workloads || {}) : /^\/grants\/\d+\/authority$/.test(pointer) ? Object.keys(document.mcp?.authorities || {}) : null;
    if (s.enum || Object.hasOwn(s, 'const') || referenceOptions) { const values = referenceOptions || s.enum || [s.const]; return `<select ${attrs} data-type="${typeof value}">${!values.some(v => v === value) ? `<option selected value="${h(value)}">Unsupported/unknown: ${h(value)}</option>` : ''}${valueOptions(values, value, pointer)}</select>`; }
    if (actual === 'boolean') return `<select ${attrs} data-type="boolean"><option ${value ? 'selected' : ''}>true</option><option ${value ? '' : 'selected'}>false</option></select>`;
    return `<input ${attrs} data-type="${actual}" type="${sensitive ? 'password' : 'text'}" ${actual === 'number' ? 'inputmode="decimal"' : ''} value="${h(invalidControls.get(pointer) ?? value)}" spellcheck="false" autocomplete="off">`;
  }
  function field(value, sourceSchema, pointer, name) {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const collection = actual === 'object' || actual === 'array';
    const term = search.toLowerCase();
    const pathMatches = !term || pointer.toLowerCase().includes(term);
    if (!collection && !pathMatches) return '';

    const s = shape(sourceSchema, schema);
    const ownErrors = errors.filter(error => error.startsWith(`${pointer}:`));
    const publicPointer = publicHelpPointer(schema, pointer);
    const helpAttr = publicPointer ? `data-help-schema="${h(publicPointer)}"` : '';
    const attrs = `${helpAttr} data-pointer="${h(pointer)}" aria-label="${h(pointer)}"`;
    const removeButton = `<button type="button" class="quiet small-button" data-cfg="remove" data-pointer="${h(pointer)}" aria-label="Remove ${h(pointer)}">Remove</button>`;
    const hint = `<span class="cfg-path">${h(pointer)}${s.format ? ` · ${h(s.format)}` : ''}${s.minimum !== undefined ? ` · min ${s.minimum}` : ''}${s.maximum !== undefined ? ` · max ${s.maximum}` : ''}</span>`;
    const issue = ownErrors.length ? `<div class="cfg-field-error">${ownErrors.map(error => h(error)).join('<br>')}</div>` : '';
    const typeChoice = typeControl(s, actual, pointer);
    if (collection) {
      const entries = Object.entries(value);
      const properties = s.properties;
      const missing = Object.keys(properties).filter(key => !Object.hasOwn(value, key));
      const matching = pathMatches || JSON.stringify(value).toLowerCase().includes(term) || missing.some(key => `${pointer}/${key}`.toLowerCase().includes(term));
      if (!matching) return '';
      return `<details class="cfg-group" ${helpAttr} data-path="${h(pointer)}" ${openPaths.has(pointer) || search ? 'open' : ''}><summary><strong>${h(label(name))}</strong><span>${actual === 'array' ? `${entries.length} items` : `${entries.length} set ${entries.length === 1 ? 'field' : 'fields'}`}</span></summary><div class="cfg-group-body">${hint}${issue}${typeChoice}<div class="cfg-group-actions">${removeButton}${actual === 'array' ? `<button type="button" class="quiet small-button" data-cfg="append" data-pointer="${h(pointer)}" aria-label="Add item to ${h(pointer)}">+ Add item</button>` : missing.length ? `<label>Add field<select data-add-select="${h(pointer)}"><option value="">Choose field…</option>${fieldOptions(missing)}</select></label>` : ''}${actual === 'object' && (typeof s.additionalProperties === 'object' || s.additionalProperties === true || !Object.keys(properties).length) ? `<button type="button" class="quiet small-button" data-cfg="map-add" data-pointer="${h(pointer)}" aria-label="Add entry to ${h(pointer)}">+ Add entry</button>` : ''}</div>${entries.map(([key, v]) => {
        const childSchema = actual === 'array' ? s.items || {} : hasOwn(properties, key) ? properties[key] : (typeof s.additionalProperties === 'object' ? s.additionalProperties : {});
        const unsupported = actual !== 'array' && !Object.hasOwn(properties, key) && s.additionalProperties === false;
        return `${unsupported ? `<div class="cfg-unsupported">Unsupported field preserved: ${h(key)}. Native schema rejects it.</div>` : ''}${actual === 'array' ? `<div class="cfg-order"><button type="button" class="quiet small-button" data-cfg="move-up" data-pointer="${h(pointer)}/${key}" ${Number(key) === 0 ? 'disabled' : ''}>Move item ${key} up</button><button type="button" class="quiet small-button" data-cfg="move-down" data-pointer="${h(pointer)}/${key}" ${Number(key) === entries.length - 1 ? 'disabled' : ''}>Move item ${key} down</button></div>` : ''}${field(v, childSchema, `${pointer}/${encode(key)}`, key)}`;
      }).join('')}${!entries.length ? '<p class="hint">Empty collection preserved. Add an entry explicitly; no defaults are silently inserted.</p>' : ''}</div></details>`;
    }
    const sensitive = isMaskedPointer(pointer);
    const control = leafControl(value, s, pointer, actual, attrs, sensitive);
    return `<div class="cfg-field ${ownErrors.length ? 'invalid' : ''}"><div class="cfg-field-label"><label>${h(label(name))}</label>${removeButton}</div>${hint}${typeChoice}${control}${sensitive ? `<small>Masked local value. No transport. This field remains editable.</small>` : ''}${issue}</div>`;
  }
  function render() {
    if (ownsConfigurationView(root, editorView)) renderEditor();
  }
  function renderEditor() {
    const selectedSchema = hasOwn(schema.properties, section) ? schema.properties[section] : {};
    const sections = sidebarSections(document);
    root.innerHTML = `<div class="configuration"><header class="cfg-header"><a class="wordmark" href="#/workbench">${brandMarkup('LOCAL CONFIGURATION')}</a><div><h1>Complete configuration</h1><p>Local editor · no native execution · ${dirty ? 'Unsaved changes' : 'Saved / unchanged'}</p></div></header><div class="cfg-toolbar"><button data-cfg="load-linux">Load example</button><button data-cfg="validate" class="quiet">Validate</button><button data-cfg="save">Save locally</button><details class="cfg-more" ${moreActionsOpen ? 'open' : ''}><summary>More actions</summary><div class="cfg-more-items"><button data-cfg="load-policy" class="quiet">Load saved policy</button><button data-cfg="import" class="quiet">Import JSON</button><button data-cfg="export" class="quiet">Export JSON</button><button data-cfg="discard" class="quiet">Discard</button><button data-cfg="coverage" class="quiet">Field coverage</button></div></details><a href="#/workbench">← Workbench</a></div><div class="cfg-message" role="status">${h(message)}${removalUndo ? '<button class="quiet" data-cfg="undo-remove">Undo removal</button>' : ''}</div><div class="cfg-layout"><aside class="cfg-sidebar"><label>Find field<input type="search" id="cfg-search" value="${h(search)}" placeholder="e.g. activation, timeout, DPoP"></label><label class="cfg-section-picker">Section<select id="cfg-section-picker">${sidebarSelectorMarkup(sections, section)}</select></label><nav aria-label="Configuration sections">${sidebarNavigationMarkup(sections, document, section)}</nav><details class="cfg-scope"><summary>Editing scope</summary><p>All supported native fields are editable here. No native code or provider connection runs. Window and custody previews remain in the workbench.</p></details></aside><main class="cfg-content"><div class="cfg-section-head"><h2>${h(sections[section])}</h2><span>${Object.hasOwn(document, section) ? 'Present in proposal' : 'Absent · unchanged until explicitly added'}</span></div>${search ? `<p class="hint">Search applies to field paths in the selected section, including fields available through “Add supported field”.</p>` : ''}${Object.hasOwn(document, section) ? field(document[section], selectedSchema, `/${section}`, section) : `<div class="cfg-absent"><p>This optional section is absent. Rendering does not insert it.</p><button data-cfg="add-root" data-section="${h(section)}">Add ${h(sections[section])}</button></div>`}<section class="cfg-errors" aria-label="Validation findings"><h2>${errors.length ? `${errors.length} validation finding(s)` : 'Validation'}</h2>${errors.length ? `<ul>${errors.slice(0, 80).map(e => `<li>${h(e)}</li>`).join('')}</ul>` : '<p>No browser schema findings in the last check. Full native protected-file, composition, provider and authorization checks remain required.</p>'}</section><details class="cfg-diff"><summary>Untouched source / proposed changes</summary><p>Untouched source remains in browser storage. No parser/renderer defaults are applied.</p><div class="cfg-two"><div><h3>Untouched source</h3><pre>${h(JSON.stringify(original, null, 2))}</pre></div><div><h3>Current proposal</h3><pre>${h(JSON.stringify(document, null, 2))}</pre></div></div></details></main></div><dialog id="cfg-dialog" aria-labelledby="cfg-dialog-title"></dialog></div>`;
    editorView = root.querySelector('.configuration');
    bind();
  }
  function bind() {
    root.onclick = async event => {
      // Cancel navigation synchronously, before any asynchronous action yields.
      if (dirty && event.target.closest('a[href]')) { event.preventDefault(); notify('Save locally or discard the proposal before leaving.'); return; }
      const button = event.target.closest('[data-cfg]');
      if (button) {
        moreActionsOpen = false;
        root.querySelector('.cfg-more').open = false;
        await performConfigurationAction(() => action(button.dataset.cfg, button.dataset), notify);
      }
    };
    for (const details of root.querySelectorAll('details[data-path]')) details.ontoggle = () => details.open ? openPaths.add(details.dataset.path) : openPaths.delete(details.dataset.path);
    const moreActions = root.querySelector('.cfg-more');
    moreActions.ontoggle = () => { moreActionsOpen = moreActions.open; };
    moreActions.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); moreActions.open = false; moreActions.querySelector('summary').focus(); }
    };
    root.querySelector('#cfg-search').oninput = event => { search = event.target.value; render(); const input = root.querySelector('#cfg-search'); input.focus(); input.setSelectionRange(search.length, search.length); };
    root.querySelector('#cfg-section-picker').onchange = async event => {
      await performConfigurationAction(() => action('section', { section: event.target.value }), notify);
    };
    for (const control of root.querySelectorAll('[data-pointer][data-type]')) {
      const applyControl = event => {
      const input = event.target; let value = input.value;
      if (input.dataset.type === 'boolean') value = value === 'true';
      else if (input.dataset.type === 'number') { if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) { invalidControls.set(input.dataset.pointer, value); change(); input.setCustomValidity('Enter a finite JSON number.'); root.querySelector('.cfg-message').textContent = 'Invalid numeric input retained. Save and export are blocked until corrected or discarded.'; return; } value = Number(value); }
      input.setCustomValidity(''); update(input.dataset.pointer, value); message = 'Field updated in the local proposal. Siblings and unknown fields are preserved.';
      root.querySelector('.cfg-message').textContent = message;
      };
      control.oninput = applyControl;
      control.onchange = event => { applyControl(event); render(); };
    }
    for (const select of root.querySelectorAll('[data-add-select]')) select.onchange = event => {
      const parent = event.target.dataset.addSelect; const key = event.target.value; if (!key) return;
      const s = shape(findSchema(parent), schema).properties[key]; update(`${parent}/${encode(key)}`, defaultValue(s)); openPaths.add(`${parent}/${encode(key)}`); render();
    };
    for (const select of root.querySelectorAll('[data-change-type]')) select.onchange = event => {
      const type = event.target.value; const values = { string: '', number: 0, boolean: false, object: {}, array: [], null: null };
      update(event.target.dataset.changeType, values[type]); render();
    };
  }
  function dialogForm(title, content, submit, handler) {
    const dialog = root.querySelector('#cfg-dialog');
    dialog.innerHTML = `<h2 id="cfg-dialog-title">${h(title)}</h2><form id="cfg-dialog-form">${content}<p id="cfg-dialog-error" class="error" role="alert"></p><div class="actions"><button>${h(submit)}</button><button type="button" class="quiet" data-cfg="close">Cancel</button></div></form>`;
    dialog.showModal(); dialog.querySelector('form').onsubmit = async event => { event.preventDefault(); try { await handler(new FormData(event.target)); } catch (error) { root.querySelector('#cfg-dialog-error').textContent = error.message; } };
    return dialog;
  }
  function importText(text) {
    const parsed = parseDocument(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Policy root must be an object.');
    replacementRevision++;
    removalUndo = null; original = clone(parsed); document = clone(parsed); section = 'sources'; dirty = false; hooks.changed(false); check();
    state.nativeEditor = { original: clone(original), document: clone(document) }; hooks.save();
    notify(`Imported locally without coercion. ${errors.length} schema finding(s); unknown fields preserved. No native/provider check.`);
  }
  async function loadExample() {
    const revision = ++replacementRevision;
    const result = await fetchExampleDocument().then(
      text => ({ text }),
      error => ({ error }),
    );
    // Only the owning editor processes a completed read, including its error.
    if (revision === replacementRevision && ownsConfigurationView(root, editorView)) {
      if (Object.hasOwn(result, 'error')) throw result.error;
      importText(result.text);
    }
  }
  function persistProposal() {
    check();
    state.nativeEditor = { original: clone(original), document: clone(document) };
    // Invalid or forward documents are retained as drafts without replacing the accepted policy.
    if (!errors.length) state.policy = clone(document);
    dirty = false;
    hooks.changed(false);
    hooks.save();
  }
  async function action(name, attributes) {
    return actions.get(name)?.(attributes);
  }

  function replaceCleanProposal(changeDescription, replace) {
    if (dirty) {
      notify(`Save or discard the current proposal before ${changeDescription}.`);
      return;
    }
    return replace();
  }

  function selectSection({ section: selected }) {
    section = selected;
    search = '';
    render();
  }

  function addSection({ section: selected }) {
    const rootSchema = hasOwn(schema.properties, selected) ? schema.properties[selected] : {};
    const pointer = `/${selected}`;
    update(pointer, defaultValue(rootSchema));
    openPaths.add(pointer);
    render();
  }

  function removeField({ pointer }) {
    const before = { document: clone(document), invalid: new Map(invalidControls), dirty };
    remove(pointer);
    removalUndo = before;
    message = `Removed ${pointer} from this proposal. Undo is available until the next edit, save or document replacement.`;
    render();
  }

  function undoRemove() {
    if (!removalUndo) return;
    document = removalUndo.document;
    dirty = removalUndo.dirty;
    invalidControls.clear();
    for (const [path, value] of removalUndo.invalid) invalidControls.set(path, value);
    removalUndo = null;
    hooks.changed(dirty);
    check();
    notify('Removal undone. The previous proposal and any invalid inputs were restored.');
  }

  function moveItem({ pointer }, direction) {
    const parts = keys(pointer);
    const index = Number(parts.pop());
    const parent = '/' + parts.map(encode).join('/');
    const array = readOwnPointer(document, parent);
    const next = index + direction;
    if (next >= 0 && next < array.length) {
      [array[index], array[next]] = [array[next], array[index]];
      reindexArrayInputs(invalidControls, parent, current => current === index ? next : current === next ? index : current);
      change();
      render();
    }
  }

  function appendItem({ pointer }) {
    const array = readOwnPointer(document, pointer);
    const fieldSchema = shape(findSchema(pointer), schema);
    array.push(defaultValue(fieldSchema.items || {}));
    change();
    openPaths.add(`${pointer}/${array.length - 1}`);
    render();
  }

  function replaceNull({ pointer }) {
    update(pointer, defaultValue(findSchema(pointer)));
    render();
  }

  function openMapEntryDialog({ pointer }) {
    replacementRevision++;
    const parentSchema = shape(findSchema(pointer), schema);
    const nameSchema = shape(parentSchema.propertyNames || {}, schema);
    const choices = nameSchema.enum;
    dialogForm('Add named configuration entry', `<label>Entry identifier${choices ? `<select name="key">${choices.map(key => `<option>${h(key)}</option>`).join('')}</select>` : `<input name="key" required maxlength="100" autocomplete="off" ${nameSchema.pattern ? `pattern="${h(nameSchema.pattern)}"` : ''}>`}</label><p>Identifiers are case-sensitive in JSON. Existing names are rejected; validation checks policy identifier rules.</p>`, 'Add entry', form => {
    const key = form.get('key'); const object = readOwnPointer(document, pointer);
    if (Object.hasOwn(object, key)) throw new Error('This entry already exists. No sibling was overwritten.');
    const s = shape(findSchema(pointer), schema); update(`${pointer}/${encode(key)}`, defaultValue(s.additionalProperties || {})); openPaths.add(`${pointer}/${encode(key)}`); render();
    });
  }

  function checkProposal() {
    check();
    notify(`${errors.length ? 'Validation rejected this proposal' : 'Checked locally: schema and references passed. Next: review your proposal, then save locally or export JSON'}. Native filesystem, signature, include resolution, lifecycle and provider validation have not run.`);
  }

  function saveProposal() {
    if (invalidControls.size) {
      notify('Correct or discard invalid numeric inputs before saving. No value was coerced or lost.');
      return;
    }
    replacementRevision++;
    removalUndo = null;
    persistProposal();
    notify(errors.length ? 'Saved locally as an INVALID draft with all fields intact. Active native policy was not replaced.' : 'Saved locally. No native validation or activation occurred.');
  }

  function discardProposal() {
    replacementRevision++;
    removalUndo = null;
    invalidControls.clear();
    document = clone(original);
    // Persist the restored document so reopening cannot resurrect the discarded proposal.
    persistProposal();
    notify('Proposal discarded; untouched imported source restored exactly and saved locally.');
  }

  function exportProposal() {
    if (invalidControls.size) {
      notify('Correct or discard invalid numeric input before exporting.');
      return;
    }
    hooks.exportJSON(document, 'cq-local-configuration.json');
    notify('Current proposal exported locally, including unsupported fields. No upload.');
  }

  function exportSchemaInventory() {
    hooks.exportJSON({ schema: 'local/policy-schema.json', paths: schemaInventory(schema), runtimeQualification: false }, 'cq-schema-control-coverage.json');
    notify('Schema control inventory exported. This maps controls, not native runtime qualification.');
  }

  function openImportDialog() {
    replacementRevision++;
    let fileGeneration = 0;
    const dialog = dialogForm('Import local configuration JSON', '<label>JSON document<textarea name="json" id="cfg-import-text" required spellcheck="false"></textarea></label><label>Or select a local JSON file<input id="cfg-import-file" type="file" accept="application/json,.json"></label><p>Duplicate keys and malformed JSON reject the import. Unknown/unsupported fields remain visible with validation errors.</p>', 'Import locally', form => {
      fileGeneration++;
      importText(form.get('json'));
    });
    const fileText = dialog.querySelector('#cfg-import-text');
    const fileError = dialog.querySelector('#cfg-dialog-error');
    const visible = () => dialog.open && onConfigurationRoute(root) && fileText.isConnected && fileError.isConnected;
    // Typing and submitting both supersede any outstanding local file read.
    fileText.oninput = () => { fileGeneration++; };
    dialog.querySelector('#cfg-import-file').onchange = async event => {
      const current = ++fileGeneration;
      const file = event.target.files[0];
      if (!file || !visible()) return;
      if (file.size > 1048576) { fileError.textContent = 'Maximum 1 MiB'; return; }
      const stillCurrent = () => current === fileGeneration && visible();
      try {
        const text = await file.text();
        if (stillCurrent()) {
          fileText.value = text;
          fileError.textContent = '';
        }
      } catch {
        if (stillCurrent()) fileError.textContent = 'The local file could not be read. Your current document is unchanged.';
      }
    };
  }

  const actions = new Map([
    ['section', selectSection],
    ['load-policy', () => replaceCleanProposal('loading the saved policy', () => importText(JSON.stringify(state.policy)))],
    ['load-linux', () => replaceCleanProposal('loading a different source', loadExample)],
    ['add-root', addSection],
    ['remove', removeField],
    ['undo-remove', undoRemove],
    ['move-up', attributes => moveItem(attributes, -1)],
    ['move-down', attributes => moveItem(attributes, 1)],
    ['append', appendItem],
    ['replace-null', replaceNull],
    ['map-add', openMapEntryDialog],
    ['validate', checkProposal],
    ['save', saveProposal],
    ['discard', discardProposal],
    ['export', exportProposal],
    ['coverage', exportSchemaInventory],
    ['close', () => { root.querySelector('#cfg-dialog').close(); }],
    ['import', () => replaceCleanProposal('importing', openImportDialog)],
  ]);
  check(); render();
}
