import test from 'node:test';
import assert from 'node:assert/strict';
import { motionCatalog } from './motion-catalog.js';
import { normaliseStoryWord, PERSONA_COUNT, STEP_DURATION, createOptionalSchedule, createScenarioSession, createStoryRotation, createVariantRotation, sessionStep, staticScenario, storyReservationSessions } from './scenario-flow.js';

const variants = {
  identity: [{ name: 'GitHub', asset: 'github.svg' }, { name: 'Okta', asset: 'okta.svg' }],
  'identity-2': [{ name: 'GitHub', asset: 'github.svg' }, { name: 'Auth0', asset: 'auth0.svg' }],
  local: [{ name: 'Local file', asset: 'local.svg' }],
  remote: [{ name: 'Google Drive', asset: 'drive.svg' }, { name: 'Dropbox', asset: 'dropbox.svg' }],
  shell: [{ name: 'Bash', asset: 'bash.svg' }, { name: 'PowerShell', asset: 'pwsh.svg' }],
  container: [{ name: 'Docker', asset: 'docker.svg' }, { name: 'Kubernetes', asset: 'k8s.svg' }],
  cloud: [{ name: 'AWS', asset: 'aws.svg' }, { name: 'Netlify', asset: 'netlify.svg' }],
  ci: [{ name: 'GitHub Actions', asset: 'actions.svg' }, { name: 'Jenkins', asset: 'jenkins.svg' }],
};

function seeded(seed) {
  let value = seed;
  return () => ((value = value * 16807 % 2147483647) - 1) / 2147483646;
}

test('the catalog offers at least twenty-four contexts with both user goals and the exact alternative', () => {
  const session = createScenarioSession({ variantPools: variants, random: seeded(3) });
  assert.ok(PERSONA_COUNT >= 24);
  assert.match(session.prefix, /^As .+, (I need to|my human operator needs to) .+ and .+,$/);
  assert.equal(session.suffix, 'or I can use CircularQuay.');
});

test('each session has two fully connected workloads with distinct identity, vault, and target choices', () => {
  const session = createScenarioSession({ variantPools: variants, random: seeded(11) });
  assert.equal(session.tasks.length, 2);
  assert.ok(session.tasks.every(task => task.length >= 3 && task.length <= 4));
  assert.equal(session.legs.length, session.clauses.length * 2);
  assert.deepEqual(session.legs.map(leg => leg.clauseIndex), session.clauses.flatMap((_, index) => [index, index]));

  const [first, second] = session.tasks;
  assert.match(first[0].text, /^(all I have to do is|all my human operator has to do is) sign in to /);
  assert.match(second[0].text, /^then sign in to /);
  assert.match(first[1].text, /^open the .+ vault$/);
  assert.match(second[1].text, /^open the .+ vault$/);
  assert.notEqual(first[0].references[0], second[0].references[0]);
  assert.notEqual(first[1].references[0], second[1].references[0]);
  assert.notEqual(first.at(-1).references[0], second.at(-1).references[0]);

  for (const task of session.tasks) {
    for (const item of task) {
      assert.equal(item.legs.length, 2);
      assert.notEqual(item.legs[0].direction, item.legs[1].direction);
    }
    assert.deepEqual(task[0].legs.map(leg => leg.direction), ['reverse', 'forward']);
    assert.deepEqual(task[1].legs.map(leg => leg.direction), ['reverse', 'forward']);
    assert.deepEqual(task.at(-1).legs.map(leg => leg.direction), ['forward', 'reverse']);
  }
});

test('two IDP tiles never receive the same selected mark when alternatives exist', () => {
  for (let seed = 1; seed < 40; seed++) {
    const session = createScenarioSession({ variantPools: variants, random: seeded(seed) });
    assert.notEqual(session.selection.identity.asset, session.selection['identity-2'].asset);
  }
});

test('optional steps are sparse, can be absent, and all feature copies remain reachable', () => {
  const seen = new Set();
  const random = seeded(17);
  let optionalWorkloads = 0;
  for (let index = 1; index <= 300; index++) {
    const session = createScenarioSession({ variantPools: variants, random });
    for (const item of session.clauses.filter(clause => clause.legs[0].route.startsWith('optional-'))) {
      optionalWorkloads++;
      seen.add(item.text);
      assert.equal(item.legs.length, 2);
      assert.notEqual(item.legs[0].direction, item.legs[1].direction);
    }
  }
  assert.ok(optionalWorkloads / 600 < .5);
  const none = createScenarioSession({ variantPools: variants, random: () => .9 });
  assert.equal(none.clauses.some(clause => clause.legs[0].route.startsWith('optional-')), false);
  assert.deepEqual([...seen].sort((left, right) => left.localeCompare(right, 'en')), [
    'check signing', 'limit MCP access', 'log an audit event',
    'read SCIM groups', 'request KMS access', 'use an age key',
  ]);
});

test('the balanced optional schedule leads with one visible feature and covers each four-scene mask', () => {
  const next = createOptionalSchedule({ random: seeded(41) });
  const first = [next(), next(), next(), next()];
  assert.ok(first[0].length === 1);
  assert.deepEqual(first.map(mask => mask.join()).sort((left, right) => left.localeCompare(right, 'en')), ['', '0', '0,1', '1']);
  const following = Array.from({ length: 8 }, next);
  assert.equal([...first, ...following].flat().length, 12);
  const sequence = seed => Array.from({ length: 12 }, createOptionalSchedule({ random: seeded(seed) }), mask => mask.join());
  assert.deepEqual(sequence(91), sequence(91));
});

test('optional slot masks compose none, one, or both optional workload clauses', () => {
  for (const [slots, clauseCount] of [[[], 6], [[0], 7], [[1], 7], [[0, 1], 8]]) {
    const session = createScenarioSession({ variantPools: variants, random: seeded(23), optionalSlots: slots });
    const optionalClauses = session.clauses.filter(item => item.legs[0].route.startsWith('optional-'));
    assert.equal(session.clauses.length, clauseCount);
    assert.deepEqual(optionalClauses.map(item => item.workloadIndex), slots);
    assert.ok(optionalClauses.every(item => item.legs.length === 2 && item.legs[0].direction !== item.legs[1].direction));
    assert.deepEqual(session.legs.map(leg => leg.clauseIndex), session.clauses.flatMap((_, index) => [index, index]));
  }
});

test('the static reduced-motion example stays on the basic connected flow', () => {
  const session = staticScenario(variants);
  assert.equal(session.clauses.some(clause => clause.legs[0].route.startsWith('optional-')), false);
  assert.deepEqual(session.clauses.map((_, index) => index + 1), [1, 2, 3, 4, 5, 6]);
});

test('story reservation uses a bounded set covering every persona, task order, and longest optional pair', () => {
  const candidates = storyReservationSessions(variants);
  assert.equal(candidates.length, PERSONA_COUNT * 4);
  assert.ok(candidates.every(candidate => candidate.tasks.length === 2 && candidate.clauses.length >= 6));
  assert.ok(candidates.some(candidate => candidate.clauses.length === 8));
});

test('reservation envelopes independently retain widest context, name, intent, and action text', () => {
  const rich = structuredClone(variants);
  rich.cloud = [
    { id: 'wide-name', name: 'Extraordinarily Wide Platform', asset: 'wide.svg', intent: 'short intent', action: { template: 'run {name}' } },
    { id: 'wide-copy', name: 'CQ', asset: 'copy.svg', intent: 'the widest intent phrase', action: { template: 'perform the widest action through {name}' } },
  ];
  const measure = item => String(item.name || item.text).length;
  const candidates = storyReservationSessions(rich, measure);
  assert.ok(candidates.some(candidate => candidate.prefix.includes('the widest intent phrase')));
  assert.ok(candidates.some(candidate => candidate.clauses.some(clause => clause.text.includes('perform the widest action through Extraordinarily Wide Platform'))));
});

test('a clause stays active across its two one-point-two-second legs and then settles', () => {
  const session = createScenarioSession({ variantPools: variants, random: seeded(29) });
  const vaultStart = STEP_DURATION * 2;
  assert.equal(sessionStep(session, vaultStart + STEP_DURATION / 2).clauseIndex, 1);
  assert.equal(sessionStep(session, vaultStart + STEP_DURATION + 1).clauseIndex, 1);
  assert.equal(sessionStep(session, session.legs.length * STEP_DURATION).settled, true);
});

test('shared rotation bags expose every identity and source before reuse while keeping each frame distinct', () => {
  const item = (id, node) => ({ id, name: id, asset: `${id}.svg`, role: node });
  const pools = {
    identity: ['i1', 'i2', 'i3'].map(id => item(id, 'identity')),
    'identity-2': ['i1', 'i2', 'i3'].map(id => item(id, 'identity')),
    local: ['s1', 's2', 's3'].map(id => item(id, 'source')),
    remote: ['s1', 's2', 's3'].map(id => item(id, 'source')),
    shell: [item('shell', 'app')], container: [item('container', 'app')], cloud: [item('cloud', 'app')], ci: [item('ci', 'app')],
  };
  const next = createVariantRotation({ variantPools: pools, random: seeded(7) });
  const selections = [next(), next(), next()];
  assert.equal(new Set(selections.flatMap(selection => [selection.identity.id, selection['identity-2'].id])).size, 3);
  assert.equal(new Set(selections.flatMap(selection => [selection.local.id, selection.remote.id])).size, 3);
  assert.ok(selections.every(selection => selection.identity.id !== selection['identity-2'].id && selection.local.id !== selection.remote.id));
});

test('rotation keeps only complete display members and marks an unusable pool as illustrative', () => {
  const first = { id: 'first', name: 'First identity', asset: 'first.svg' };
  const second = { id: 'second', name: 'Second identity', asset: 'second.svg' };
  const invalid = [
    null,
    { name: 'Missing id', asset: 'missing-id.svg' },
    { id: 'missing-name', asset: 'missing-name.svg' },
    { id: 'missing-asset', name: 'Missing asset' },
  ];
  const mixed = [...invalid, first, second];
  const next = createVariantRotation({
    variantPools: { identity: mixed, 'identity-2': mixed, local: invalid },
    random: () => 0,
  });
  for (const selection of [next(), next()]) {
    assert.deepEqual(new Set([selection.identity, selection['identity-2']]), new Set([first, second]));
    assert.deepEqual(selection.local, { id: 'illustrative-example', name: 'illustrative example', asset: '' });
  }
});

test('both identity faces display all catalog entries in the first rotation without repeating a mark in a scene', () => {
  for (const random of [seeded(14), () => .99]) {
    const optionalSchedule = createOptionalSchedule({ random });
    const variantRotation = createVariantRotation({ variantPools: motionCatalog, random });
    const storyRotation = createStoryRotation({ random });
    const seen = new Set();
    let previous = null;

    for (let index = 0; index < motionCatalog.identity.length / 2; index++) {
      const optionalSlots = optionalSchedule();
      const variantSelection = variantRotation();
      const storyChoice = storyRotation();
      previous = createScenarioSession({ variantPools: motionCatalog, previous, optionalSlots, variantSelection, storyChoice, random });
      const { identity, 'identity-2': secondary } = previous.selection;
      assert.notEqual(identity.asset, secondary.asset);
      seen.add(identity.id);
      seen.add(secondary.id);
    }

    assert.deepEqual(seen, new Set(motionCatalog.identity.map(item => item.id)));
  }
});

test('overlapping identity pools draw only variants eligible for the current face', () => {
  const shared = { id: 'shared', name: 'Primary shared', asset: 'shared.svg' };
  const secondaryShared = { ...shared, name: 'Secondary shared' };
  const first = { id: 'first', name: 'First primary', asset: 'first.svg' };
  const second = { id: 'second', name: 'Second primary', asset: 'second.svg' };
  const secondaryOnly = { id: 'secondary', name: 'Secondary only', asset: 'secondary.svg' };
  const pools = { identity: [shared, first, second], 'identity-2': [secondaryShared, secondaryOnly] };
  const next = createVariantRotation({ variantPools: pools, random: () => 0 });

  const rotations = [next(), next()];
  for (const result of rotations) assert.ok(pools.identity.includes(result.identity));
  assert.deepEqual(new Set(rotations.map(result => result['identity-2'])), new Set(pools['identity-2']));
});

test('asymmetric identity pools display a secondary-only member before starting another rotation', () => {
  const primaryOnly = { id: 'primary', name: 'Primary only', asset: 'primary.svg' };
  const shared = { id: 'shared', name: 'Shared', asset: 'shared.svg' };
  const secondaryOnly = { id: 'secondary', name: 'Secondary only', asset: 'secondary.svg' };
  const pools = { identity: [primaryOnly, shared], 'identity-2': [shared, secondaryOnly] };
  const next = createVariantRotation({ variantPools: pools, random: () => .99 });

  for (let cycle = 0; cycle < 2; cycle++) {
    const displayed = new Set();
    for (let frame = 0; frame < 2; frame++) {
      const selection = next();
      assert.ok(pools.identity.includes(selection.identity));
      assert.ok(pools['identity-2'].includes(selection['identity-2']));
      assert.notEqual(selection.identity.asset, selection['identity-2'].asset);
      displayed.add(selection.identity);
      displayed.add(selection['identity-2']);
    }
    assert.deepEqual(displayed, new Set([primaryOnly, shared, secondaryOnly]));
  }
});

test('the primary choice leaves a compatible mark when the secondary face has only one', () => {
  const first = { id: 'first', name: 'First', asset: 'first.svg' };
  const second = { id: 'second', name: 'Second', asset: 'second.svg' };
  const pools = { identity: [first, second], 'identity-2': [first] };
  const next = createVariantRotation({ variantPools: pools, random: () => .99 });

  for (let frame = 0; frame < 3; frame++) {
    const variantSelection = next();
    const session = createScenarioSession({ variantPools: pools, variantSelection, random: () => 0, optionalSlots: [] });
    assert.equal(session.selection.identity, second);
    assert.equal(session.selection['identity-2'], first);
  }
});

test('the rotation keeps the secondary selection illustrative when only one mark is available', () => {
  const first = { id: 'first', name: 'First', asset: 'shared.svg' };
  const alias = { id: 'alias', name: 'Alias', asset: 'shared.svg' };
  const pools = { identity: [first], 'identity-2': [alias] };
  const next = createVariantRotation({ variantPools: pools, random: () => .99 });

  const selection = next();
  assert.equal(selection.identity, first);
  assert.deepEqual(selection['identity-2'], { id: 'illustrative-example', name: 'illustrative example', asset: '' });
});

test('the rotation keeps the primary order when marks collide and restores distinct cards when available', () => {
  const first = { id: 'first', name: 'First', asset: 'shared.svg' };
  const alternate = { id: 'alternate', name: 'Alternate', asset: 'shared.svg' };
  const alias = { id: 'alias', name: 'Alias', asset: 'shared.svg' };
  const distinct = { id: 'distinct', name: 'Distinct', asset: 'distinct.svg' };
  const illustrative = { id: 'illustrative-example', name: 'illustrative example', asset: '' };
  const pools = { identity: [first, alternate], 'identity-2': [alias] };
  const next = createVariantRotation({ variantPools: pools, random: () => .99 });

  for (const expected of [first, alternate]) {
    const collision = next();
    assert.equal(collision.identity, expected);
    assert.deepEqual(collision['identity-2'], illustrative);
  }

  pools.identity = [];
  const secondaryOnly = next();
  assert.deepEqual(secondaryOnly.identity, illustrative);
  assert.equal(secondaryOnly['identity-2'], alias);

  pools.identity = [first, alternate];
  pools['identity-2'] = [distinct];
  const recovered = next();
  assert.equal(recovered.identity, first);
  assert.equal(recovered['identity-2'], distinct);
});

test('a queued variant displays the current catalog copy after its pool changes', () => {
  const dropped = { id: 'dropped', name: 'Dropped', asset: 'dropped.svg' };
  const displayed = { id: 'displayed', name: 'Displayed', asset: 'displayed.svg' };
  const old = { id: 'renamed', name: 'Old platform name', asset: 'platform.svg' };
  const updated = { ...old, name: 'New platform name' };
  const pools = { cloud: [dropped, displayed, old] };
  const next = createVariantRotation({ variantPools: pools, random: () => 0 });
  assert.equal(next().cloud, displayed);
  pools.cloud = [updated];

  const variantSelection = next();
  const session = createScenarioSession({ variantPools: pools, variantSelection, random: () => 0, optionalSlots: [],
    storyChoice: { personaId: 'frontend-developer', context: 'before the next deploy' } });
  assert.equal(session.selection.cloud, updated);
  assert.ok(session.clauses.some(clause => clause.references.includes(updated.name)));
});

test('catalog variant intent and action override the generic persona language', () => {
  const item = (id, node, extra = {}) => ({ id, name: id, asset: `${id}.svg`, role: node, ...extra });
  const pools = {
    identity: [item('id-one', 'identity')], 'identity-2': [item('id-two', 'identity')], local: [item('local-one', 'source')], remote: [item('remote-one', 'source')],
    shell: [item('Terminal', 'application', { intent: 'open a custom terminal', action: { template: 'launch {name}' } })],
    container: [item('Container', 'application')], cloud: [item('Cloud', 'application')], ci: [item('Pipeline', 'application', { intent: 'run custom delivery', action: { template: 'deliver through {name}' } })],
  };
  const selection = Object.fromEntries(Object.entries(pools).map(([node, values]) => [node, values[0]]));
  const session = createScenarioSession({ variantPools: pools, variantSelection: selection, random: () => 0, optionalSlots: [] });
  assert.match(session.prefix, /open a custom terminal and run custom delivery/);
  assert.ok(session.clauses.some(clause => clause.text === 'launch Terminal'));
  assert.ok(session.clauses.some(clause => clause.text === 'deliver through Pipeline'));
});

test('story rotation independently cycles actors and contexts before repeating', () => {
  const next = createStoryRotation({ random: seeded(73) });
  const choices = Array.from({ length: PERSONA_COUNT }, next);
  assert.equal(new Set(choices.map(choice => choice.personaId)).size, PERSONA_COUNT);
  assert.notEqual(choices[0].context, choices[1].context);
  const session = createScenarioSession({ variantPools: variants, storyChoice: { personaId: 'new-hire', context: 'during a Friday release' }, random: () => 0, optionalSlots: [] });
  assert.match(session.prefix, /^As a new hire during a Friday release, I need to .+ and .+,$/);
});

test('every supported persona keeps its contextual role and an unknown ID uses the normal fallback', () => {
  const roles = new Map([
    ['new-hire', 'a new hire'],
    ['frontend-developer', 'a frontend developer'],
    ['backend-developer', 'a backend developer'],
    ['mobile-developer', 'a mobile developer'],
    ['friday-developer', 'a developer'],
    ['sre', 'an SRE'],
    ['on-call', 'the on-call engineer'],
    ['release-engineer', 'a release engineer'],
    ['platform-engineer', 'a platform engineer'],
    ['qa-engineer', 'a QA engineer'],
    ['data-engineer', 'a data engineer'],
    ['researcher', 'a researcher'],
    ['contractor', 'a contractor'],
    ['maintainer', 'a maintainer'],
    ['consultant', 'a consultant'],
    ['support-engineer', 'a support engineer'],
    ['automation-maintainer', 'an automation maintainer'],
    ['homelab-owner', 'a homelab owner'],
    ['security-reviewer', 'a security reviewer'],
    ['administrator', 'an administrator'],
    ['devops-engineer', 'a DevOps engineer'],
    ['incident-coordinator', 'an incident coordinator'],
    ['product-engineer', 'a product engineer'],
    ['ai-model', 'an AI model'],
  ]);
  const next = createStoryRotation({ random: seeded(73) });
  const choices = Array.from({ length: PERSONA_COUNT }, next);
  assert.deepEqual(new Set(choices.map(choice => choice.personaId)), new Set(roles.keys()));

  const options = { variantPools: variants, random: () => 0, optionalSlots: [] };
  for (const storyChoice of choices) {
    const { personaId, context } = storyChoice;
    const session = createScenarioSession({ ...options, storyChoice });
    const narration = personaId === 'ai-model' ? 'my human operator needs to' : 'I need to';
    assert.equal(session.id, personaId);
    assert.ok(session.prefix.startsWith(`As ${roles.get(personaId)} ${context}, ${narration} `), personaId);
  }

  const context = 'with a waiting build';
  const implicit = createScenarioSession({ ...options, storyChoice: { context } });
  const unknown = createScenarioSession({ ...options, storyChoice: { personaId: 'unlisted-persona', context } });
  assert.deepEqual(unknown, implicit);
});

test('story tokens trim punctuation while retaining Unicode and reference paths', () => {
  for (const [input, expected] of [
    ['(GitHub),', 'github'], ['“مفاتيح”', 'مفاتيح'], ['…𐐀١…', '𐐨١'],
    ['../docs/guide!', '/docs/guide'], ['!!two words!!', 'two words'],
    ['...', ''], ['', ''], ['a' + '!'.repeat(100_000), 'a'],
  ]) assert.equal(normaliseStoryWord(input), expected);
});

test('either workload can show the opening optional feature and the next bag stays complete', () => {
  for (const [value, openingSlot] of [[0.25, 0], [0.75, 1]]) {
    const random = () => value;
    const next = createOptionalSchedule({ random });
    const opening = next();
    assert.deepEqual(opening, [openingSlot]);
    const firstBag = [opening, next(), next(), next()];
    const secondBag = Array.from({ length: 4 }, next);
    for (const bag of [firstBag, secondBag]) {
      assert.deepEqual(new Set(bag.map(mask => mask.join(','))), new Set(['', '0', '1', '0,1']));
      for (const optionalSlots of bag) {
        const session = createScenarioSession({ variantPools: variants, random, optionalSlots });
        const optional = session.clauses.filter(clause => clause.legs[0].route.startsWith('optional-'));
        assert.deepEqual(optional.map(clause => clause.workloadIndex), optionalSlots);
        assert.equal(new Set(optional.map(clause => clause.legs[0].route)).size, optional.length);
      }
    }
  }
});

test('a preview without secondary pools keeps both cards distinct across bag refills', () => {
  const identity = motionCatalog.identity.slice(0, 4);
  const local = motionCatalog.local.slice(0, 4);
  const next = createVariantRotation({ variantPools: { identity, local }, random: seeded(31) });
  for (let cycle = 0; cycle < 2; cycle++) {
    const [first, second] = [next(), next()];
    assert.deepEqual(new Set([first.identity, first['identity-2'], second.identity, second['identity-2']]), new Set(identity));
    assert.deepEqual(new Set([first.local, first.remote, second.local, second.remote]), new Set(local));
    assert.equal(second.cloud.name, 'illustrative example');
    assert.equal(second.cloud.asset, '');
  }
});

test('a returning preview rotates the previous identity and preserves narration with or without context', () => {
  const options = { variantPools: motionCatalog, random: () => 0, optionalSlots: [] };
  const initial = createScenarioSession({ ...options, storyChoice: { personaId: 'new-hire' } });
  const agent = createScenarioSession({ ...options, previous: initial, storyChoice: { personaId: 'ai-model' } });
  assert.notEqual(agent.selection.identity.asset, initial.selection.identity.asset);
  assert.notEqual(agent.selection.identity.asset, agent.selection['identity-2'].asset);
  assert.match(initial.prefix, /^As a new hire on day one, I need to /);
  assert.match(agent.prefix, /^As an AI model, my human operator needs to /);

  const context = 'with a waiting build';
  const withContext = createScenarioSession({ ...options, previous: agent, storyChoice: { personaId: 'ai-model', context } });
  assert.equal(withContext.prefix, agent.prefix.replace('As an AI model,', `As an AI model ${context},`));
  assert.equal(withContext.suffix, agent.suffix);
});

test('an incomplete identity pair leaves usable source cards visible and recovers when a mark returns', () => {
  const primary = motionCatalog.identity[0];
  const secondary = motionCatalog['identity-2'].find(item => item.asset !== primary.asset);
  const pools = { ...motionCatalog, identity: [], 'identity-2': [secondary] };
  const rotate = createVariantRotation({ variantPools: pools, random: () => 0 });

  const incomplete = rotate();
  assert.equal(incomplete.identity.name, 'illustrative example');
  assert.equal(incomplete['identity-2'].id, secondary.id);
  assert.ok(incomplete.local.asset && incomplete.remote.asset);
  assert.notEqual(incomplete.local.asset, incomplete.remote.asset);

  pools.identity = [primary];
  const recovered = rotate();
  assert.equal(recovered.identity.id, primary.id);
  assert.equal(recovered['identity-2'].id, secondary.id);
  assert.ok(recovered.local.asset && recovered.remote.asset);
  assert.notEqual(recovered.local.asset, recovered.remote.asset);
});

test('a blank variant action does not obscure meaningful copy in the default story reservation', () => {
  const platform = { name: 'Example Deployment Platform', asset: 'platform.svg', action: '' };
  const alternate = { name: 'Preview', asset: 'preview.svg', action: 'preview a new release with {name}' };
  const pools = { ...variants, cloud: [platform, alternate] };
  const candidates = storyReservationSessions(pools);
  assert.ok(candidates.every(candidate => candidate.selection.cloud.name === platform.name));
  const deployClauses = candidates.flatMap(candidate => candidate.clauses).filter(clause => clause.legs[0].route === 'out-cloud');
  assert.ok(deployClauses.length > 0);
  assert.ok(deployClauses.every(clause => clause.text === `preview a new release with ${platform.name}`));
  assert.ok(storyReservationSessions({ ...pools, cloud: [platform] }).some(candidate =>
    candidate.clauses.some(clause => clause.text === `deploy to ${platform.name}`)));
});
