import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDocument, validate, referenceErrors, schemaInventory } from './local/schema-tools.js';
const schema = JSON.parse(readFileSync(new URL('./local/policy-schema.json', import.meta.url)));
const text = readFileSync(new URL('./local/linux-example.json', import.meta.url), 'utf8');

test('canonical Linux fixture retains all nested values through parse/save/export', () => {
  const original = JSON.parse(text);
  const document = parseDocument(text);
  assert.deepEqual(document, original);
  assert.deepEqual(validate(document, schema), []);
  assert.deepEqual(referenceErrors(document), []);
  document.observability.metrics.interval_seconds = 45;
  document.workloads['reference-api'].targets['systemd-credential'].activation = 'reload';
  const edited = parseDocument(JSON.stringify(document));
  assert.equal(edited.observability.metrics.interval_seconds, 45);
  assert.equal(edited.workloads['reference-api'].targets['systemd-credential'].activation, 'reload');
  assert.deepEqual(edited.workloads['reference-api'].snapshot, original.workloads['reference-api'].snapshot);
  assert.deepEqual(edited.mcp, original.mcp);
});

test('absent, false, empty, null and unknown fields are preserved without accepting unsupported config', () => {
  const raw = '{"version":1,"sources":{},"workloads":{},"future":{"disabled":false,"empty":"","null":null,"items":[]}}';
  const document = parseDocument(raw);
  assert.equal(JSON.stringify(document), raw);
  assert.ok(validate(document, schema).some(error => error.includes('/future')));
  assert.equal(Object.hasOwn(document, 'grants'), false);
});

test('duplicate keys, malformed numbers/strings and unsafe JSON depth reject before replacement', () => {
  for (const input of ['{"version":1,"version":2}', '{"a":{"x":1,"x":2}}', '{"x":01}', '{"x":NaN}', '{"x":1e999}', '{"x":"unterminated}', '[1,]', '{"x":1}\u00a0']) assert.throws(() => parseDocument(input), input);
  assert.throws(() => parseDocument('['.repeat(66) + '0' + ']'.repeat(66)));
  assert.deepEqual(parseDocument('{"__proto__":{"polluted":true}}'), JSON.parse('{"__proto__":{"polluted":true}}'));
  assert.equal({}.polluted, undefined);
});

test('provider branch conditions, nested types, bounds, references and duplicate arrays deny', () => {
  const document = parseDocument(text);
  document.sources['service-sops'].type = 'aws-sm';
  assert.ok(validate(document, schema).length);
  const invalid = parseDocument(text);
  invalid.observability.metrics.interval_seconds = '30';
  assert.ok(validate(invalid, schema).some(error => error.includes('interval_seconds')));
  invalid.observability.metrics.interval_seconds = 30;
  invalid.workloads['reference-api'].bindings[0].source = 'missing';
  assert.ok(referenceErrors(invalid).some(error => error.includes('unknown source')));
  invalid.mcp.origins.push(invalid.mcp.origins[0]);
  assert.ok(validate(invalid, schema).some(error => error.includes('duplicate array')));
});

test('schema control inventory reaches provider, target, identity, telemetry, include and optional fields', () => {
  const paths = new Set(schemaInventory(schema).map(row => row.path));
  for (const path of ['/sources/{id}/age_identity_file', '/sources/{id}/vault_allowlist/*', '/workloads/{id}/targets/{id}/activation', '/workloads/{id}/bindings/*/allow_publish', '/mcp/authorities/{id}/permissions/{id}/scopes/*', '/composition/includes/*/sha256', '/observability/metrics/interval_seconds', '/updates/minimum_version']) assert.ok(paths.has(path), path);
});
