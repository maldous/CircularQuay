import assert from 'node:assert/strict';
import test from 'node:test';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';
import { motionCatalog } from './motion-catalog.js';

const scene = `
  <section class="journey">
    <div class="ecosystem">
      <div class="hub-disc"></div>
      <svg class="journey-connections">
        <path data-route="identity" data-kind="incoming" data-from="identity"></path>
        <path data-route="local" data-kind="incoming" data-from="local"></path>
        <path data-optional-route="age"></path>
        <path data-optional-route="directory"></path>
        <path data-optional-route="signed"></path>
        <g class="packets"></g>
      </svg>
      <div class="flow-node" data-node="identity">
        <img data-icon-current><img data-icon-next>
        <span class="node-name">Starting identity</span><span class="node-role"></span>
      </div>
      <div class="flow-node" data-node="identity-2">
        <img data-icon-current><img data-icon-next>
        <span class="node-name">Unconfigured identity</span>
      </div>
      <div class="flow-node" data-node="container">
        <img data-icon-current><img data-icon-next>
        <span class="node-name">Unconfigured container</span>
      </div>
      <div class="flow-node" data-node="local">
        <img data-icon-current><img data-icon-next><span class="node-name"></span>
      </div>
      <div class="flow-node" data-node="remote"><img data-icon-current><img data-icon-next></div>
      <div class="flow-node" data-node="unpaired">
        <img data-icon-current src="/fixtures/placeholder.svg"><span class="node-name">Unpaired image</span>
      </div>
      <div class="optional-node" data-optional="age"><span class="optional-face"></span></div>
      <div class="optional-node" data-optional="directory"><span class="optional-face"></span></div>
      <div class="optional-node" data-optional="signed"></div>
    </div>
    <div id="session-story" aria-hidden="true">
      <span data-story-prefix></span><span data-story-clauses></span><span data-story-alternative></span>
    </div>
  </section>`;

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

function configureGeometry(document) {
  document.querySelector('.ecosystem').rect = rect(0, 0, 1000, 600);
  document.querySelector('.hub-disc').rect = rect(450, 250, 100, 100);
  document.querySelector('[data-node="identity"]').rect = rect(350, 70, 100, 100);
  document.querySelector('[data-node="local"]').rect = rect(220, 238, 100, 100);
  document.querySelector('[data-optional="age"]').rect = rect(350, 194, 100, 50);
  const directory = document.querySelector('[data-optional="directory"]');
  directory.rect = rect(420, 444, 100, 50);
  directory.querySelector('.optional-face').rect = directory.rect;
}

function assertAxisPath(document, selector, start, end, fixedAxis) {
  const path = document.querySelector(selector).getAttribute('d');
  assert.match(path, /^M[^C]+ C/);
  const coordinates = path.slice(1).replace(' C', ' ').split(' ').map(Number);
  assert.equal(coordinates.length, 8);
  assert.ok(coordinates.every(Number.isFinite), path);
  assert.deepEqual(coordinates.slice(0, 2), start);
  assert.deepEqual(coordinates.slice(-2), end);
  for (let index = fixedAxis; index < coordinates.length; index += 2) {
    assert.equal(coordinates[index], start[fixedAxis], path);
  }
}

function useMarkupVariants(t, document) {
  const generated = ['identity', 'identity-2', 'container', 'remote'].map(key => [key, motionCatalog[key]]);
  for (const [key] of generated) delete motionCatalog[key];
  t.after(() => {
    for (const [key, variants] of generated) motionCatalog[key] = variants;
  });
  const identity = document.querySelector('[data-node="identity"]');
  const valid = { id: 'fixture-identity', name: 'Fixture identity', asset: '/fixtures/identity.svg', role: 'Fixture role' };
  identity.dataset.variants = JSON.stringify([
    null,
    { id: 'asset-only', asset: '/fixtures/missing-name.svg' },
    { id: 'name-only', name: 'Missing asset' },
    valid,
  ]);
  document.querySelector('[data-node="identity-2"]').dataset.variants =
    JSON.stringify({ name: 'Unexpected object', asset: '/fixtures/non-array.svg' });
  document.querySelector('[data-node="remote"]').dataset.variants =
    JSON.stringify([{ name: 'Fixture secondary source', asset: '/fixtures/secondary.svg' }]);
  return { identity, valid };
}

function assertUnconfiguredNode(document, selector, label) {
  const node = document.querySelector(selector);
  assert.equal(node.querySelector('.node-name').textContent, label);
  assert.equal(node.querySelector('[data-icon-current]').src, '');
}

function refuseNextPreviewImage(window) {
  const PreviewImage = window.Image;
  let refused = false;
  window.Image = class {
    constructor() {
      window.Image = PreviewImage;
      refused = true;
      throw new Error('Synthetic preview image setup failure');
    }
  };
  return () => refused;
}

test('motion starts without an intersection observer and renders finite axis-aligned paths using valid markup variants', async t => {
  const x = browser(t, { html: scene });
  const { document, window } = x;
  delete window.IntersectionObserver;
  configureGeometry(document);
  const { identity, valid } = useMarkupVariants(t, document);
  const identityPath = document.querySelector('[data-route="identity"]');
  const measure = t.mock.method(identityPath, 'getTotalLength');
  t.mock.method(Math, 'random', () => 0.23);
  await import('./motion.js');
  await x.drain();
  await x.frame(0);
  await x.frame(16);
  await x.drain();

  assert.equal(x.observers.intersection.length, 0);
  assert.equal(document.documentElement.dataset.layoutReady, 'true');
  assert.equal(document.documentElement.dataset.playing, 'true');
  await x.frame(96);
  assert.equal(identityPath.dataset.active, 'true');
  assertAxisPath(document, '[data-route="identity"]', [450, 165], [450, 265], 0);
  assertAxisPath(document, '[data-route="local"]', [320, 288], [450, 288], 1);
  assertAxisPath(document, '[data-optional-route="age"]', [400, 250], [470, 250], 1);
  assertAxisPath(document, '[data-optional-route="directory"]', [470, 350], [470, 438], 0);
  assert.equal(document.querySelector('[data-optional-route="signed"]').getAttribute('d'), null);
  assert.equal(identity.dataset.integrationId, valid.id);
  assert.equal(identity.querySelector('.node-name').textContent, valid.name);
  assert.equal(identity.querySelector('.node-name').title, valid.name);
  assert.equal(identity.querySelector('.node-role').textContent, valid.role);
  assert.equal(identity.querySelector('[data-icon-current]').src, new URL(valid.asset, document.baseURI).href);
  assertUnconfiguredNode(document, '[data-node="identity-2"]', 'Unconfigured identity');
  assertUnconfiguredNode(document, '[data-node="container"]', 'Unconfigured container');
  const remote = document.querySelector('[data-node="remote"]');
  assert.equal(remote.dataset.integrationId, '');
  assert.equal(remote.querySelector('[data-icon-current]').src, new URL('/fixtures/secondary.svg', document.baseURI).href);
  const unpaired = document.querySelector('[data-node="unpaired"]');
  assert.equal(unpaired.dataset.integrationId, undefined);
  assert.equal(unpaired.querySelector('[data-icon-current]').src, new URL('/fixtures/placeholder.svg', document.baseURI).href);

  const resize = x.observers.resize[0];
  const initialMeasurements = measure.mock.callCount();
  assert.ok(initialMeasurements > 0);
  resize.callback([]);
  await x.frame(144);
  assert.equal(measure.mock.callCount(), initialMeasurements);
  document.querySelector('.ecosystem').rect = rect(0, 0, 1100, 600);
  resize.callback([]);
  await x.frame(192);
  assert.equal(measure.mock.callCount(), initialMeasurements + 1);
  assert.equal(document.querySelector('.journey-connections').getAttribute('viewBox'), '0 0 1100 600');

  const beforeReduced = document.documentElement.dataset.session;
  const reducedImageRefused = refuseNextPreviewImage(window);
  document.documentElement.dataset.reducedMotion = 'true';
  x.event(window, 'appearance:reduced-motion');
  await x.drain();
  assert.equal(reducedImageRefused(), true);
  assert.equal(document.documentElement.dataset.session, beforeReduced);
  assert.equal(document.documentElement.dataset.playing, 'false');
  assert.equal(x.frames.size, 0);

  x.event(window, 'appearance:reduced-motion');
  await x.drain();
  assert.equal(document.documentElement.dataset.playing, 'false');
  assert.equal(x.frames.size, 0);
  const story = document.querySelector('[data-story-clauses]');
  assert.match(story.textContent, /Fixture identity/);
  assert.match(story.textContent, /illustrative example/);
  document.documentElement.dataset.reducedMotion = 'false';
  x.event(window, 'appearance:reduced-motion');
  assert.equal(document.documentElement.dataset.playing, 'true');

  const beforeTransition = document.documentElement.dataset.session;
  const queuedImageRefused = refuseNextPreviewImage(window);
  await x.frame(240);
  await x.frame(100000);
  assert.equal(queuedImageRefused(), true);
  assert.equal(document.documentElement.dataset.session, beforeTransition);
  const storyElement = document.querySelector('#session-story');
  assert.equal(storyElement.classList.contains('is-transitioning'), false);
  assert.equal(document.documentElement.dataset.playing, 'true');
  assert.equal(x.frames.size, 1);

  // Once image setup recovers, the next frame must be able to finish a handoff.
  await x.frame(100016);
  await x.advance(460);
  await x.advance(220);
  assert.notEqual(document.documentElement.dataset.session, beforeTransition);
  assert.equal(storyElement.classList.contains('is-transitioning'), false);
  assert.equal(document.documentElement.dataset.playing, 'true');
  assert.equal(x.frames.size, 1);
});

test('an appearance change during font readiness waits, and a failed font wait releases the busy state', async t => {
  const x = browser(t, { html: scene });
  const root = x.document.documentElement;
  const journey = x.document.querySelector('.journey');
  const story = x.document.querySelector('#session-story');
  const fonts = Promise.withResolvers();
  x.document.fonts.ready = fonts.promise;
  root.dataset.layoutReady = 'false';
  const { mountMotion } = await import('./motion.js');
  mountMotion(x.document);

  root.dataset.reducedMotion = 'true';
  x.event(x.window, 'appearance:reduced-motion');
  assert.equal(journey.getAttribute('aria-busy'), 'true');
  assert.equal(x.frames.size, 0);
  assert.equal(story.getAttribute('aria-hidden'), 'true');

  fonts.reject(new Error('Synthetic font readiness failure'));
  await x.drain();
  assert.equal(journey.getAttribute('aria-busy'), 'false');
  assert.equal(root.dataset.layoutReady, 'false');
  assert.equal(root.dataset.playing, 'false');
  assert.equal(story.getAttribute('aria-hidden'), 'true');
});

test('a hidden landing page applies reduced motion during startup and waits for visibility before playing', async t => {
  const x = browser(t, { html: scene });
  const { document, window } = x;
  const root = document.documentElement;
  const journey = document.querySelector('.journey');
  const story = document.querySelector('#session-story');
  const fonts = Promise.withResolvers();
  document.fonts.ready = fonts.promise;
  document.hidden = true;
  configureGeometry(document);
  const { mountMotion } = await import('./motion.js');
  mountMotion(document);
  const visibility = isIntersecting => x.observers.intersection[0].callback([{ isIntersecting }]);

  visibility(true);
  root.dataset.reducedMotion = 'true';
  x.event(window, 'appearance:reduced-motion');
  x.event(window, 'resize');
  await x.frame(0);
  assert.equal(journey.getAttribute('aria-busy'), 'true');
  assert.equal(story.getAttribute('aria-hidden'), 'true');
  assert.equal(story.style.height, undefined);
  assert.equal(root.dataset.playing, 'false');

  fonts.resolve();
  await x.drain();
  await x.frame(16);
  await x.frame(32);
  await x.drain();
  assert.equal(root.dataset.layoutReady, 'true');
  assert.equal(journey.getAttribute('aria-busy'), 'false');
  assert.equal(story.getAttribute('aria-hidden'), null);
  assert.match(story.style.height, /^\d+px$/);
  const clauseCount = story.querySelectorAll('.story-clause').length;
  assert.ok(clauseCount > 0);
  assert.ok(story.querySelectorAll('.story-clause').every(clause => clause.dataset.state === 'complete'));
  assert.equal(x.frames.size, 0);

  root.dataset.reducedMotion = 'false';
  x.event(window, 'appearance:reduced-motion');
  assert.equal(root.dataset.playing, 'false');
  assert.equal(x.frames.size, 0);
  visibility(false);
  document.hidden = false;
  x.event(document, 'visibilitychange');
  assert.equal(root.dataset.playing, 'false');
  visibility(true);
  assert.equal(root.dataset.playing, 'true');
  assert.equal(x.frames.size, 1);
  await x.frame(80);
  assert.equal(story.getAttribute('aria-hidden'), null);

  root.dataset.reducedMotion = 'true';
  x.event(window, 'appearance:reduced-motion');
  await x.drain();
  assert.equal(root.dataset.playing, 'false');
  assert.equal(x.frames.size, 0);
  assert.equal(story.querySelectorAll('.story-clause').length, clauseCount);
  assert.ok(story.querySelectorAll('.story-clause').every(clause => clause.dataset.state === 'complete'));
  assert.deepEqual(x.sources, []);
});
