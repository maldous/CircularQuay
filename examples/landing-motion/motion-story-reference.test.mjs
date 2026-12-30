import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
function size(width, height) {
  return { left: 0, top: 0, right: width, bottom: height, width, height };
}

async function motionFixture(t, name) {
  const view = browser(t, { html });
  const document = view.document;
  const root = document.documentElement;
  const ecosystem = document.querySelector('.ecosystem');
  ecosystem.rect = size(1000, 600);
  root.lang = 'en';
  root.dir = 'ltr';
  root.dataset.reducedMotion = 'false';
  view.beforeRestore(() => {
    document.hidden = true;
    view.event(document, 'visibilitychange');
  });
  t.mock.method(Math, 'random', () => 0.23);
  const motion = await import(`./motion.js?story-reference=${name}`);
  await view.frame(0);
  await view.frame(16);
  assert.equal(root.dataset.layoutReady, 'true');
  return { view, motion, root, ecosystem };
}

test('story reference matching preserves the longest product name across case and punctuation', async t => {
  const { motion, view } = await motionFixture(t, 'matching');
  const names = Object.freeze(['AWS', 'Google Drive', 'AWS IAM', 'AWS IAM Identity Center']);
  const match = motion.createStoryReferenceMatcher(names);
  const words = ['Open', '“AWS', 'IAM', 'Identity', 'Center,”', 'then', '(Google', 'Drive).'];
  assert.deepEqual(match(words, 1), ['aws', 'iam', 'identity', 'center']);
  assert.deepEqual(match(words, 6), ['google', 'drive']);
  assert.deepEqual(match(['AWS', 'IAM,'], 0), ['aws', 'iam']);
  assert.deepEqual(match(['aws', 'service'], 0), ['aws']);
  assert.equal(match(words, 2), undefined);
  assert.equal(match(['AWSome'], 0), undefined);
  assert.equal(motion.createStoryReferenceMatcher([])(words, 1), undefined);

  const products = view.document.querySelectorAll('.story-product');
  assert.ok(products.length > 0);
  assert.ok(products.some(product => product.querySelectorAll('.story-word-base').length > 1));
  for (const product of products) {
    const base = product.querySelectorAll('.story-word-base').map(word => word.textContent);
    const reveal = product.querySelectorAll('.story-word-reveal');
    assert.deepEqual(reveal.map(word => word.textContent), base);
    assert.ok(reveal.every(word => word.getAttribute('aria-hidden') === 'true'));
  }
});

test('a layout resize updates paths immediately offscreen and on the next frame during playback', async t => {
  const { view, root, ecosystem } = await motionFixture(t, 'resize');
  const svg = view.document.querySelector('.journey-connections');
  const session = root.dataset.session;
  assert.equal(svg.getAttribute('viewBox'), '0 0 1000 600');
  assert.equal(root.dataset.playing, 'false');
  assert.equal(view.observers.resize.length, 1);

  const route = svg.querySelector('[data-route="identity"]');
  const oldPath = route.getAttribute('d');
  view.document.querySelector('[data-node="identity"]').rect = size(150, 80);
  ecosystem.rect = size(740, 900);
  view.observers.resize[0].callback([{ target: ecosystem, contentRect: ecosystem.rect }]);
  assert.equal(svg.getAttribute('viewBox'), '0 0 740 900');
  const resizedPath = route.getAttribute('d');
  assert.notEqual(resizedPath, oldPath);
  assert.match(resizedPath, /^M150 76 C/);
  assert.doesNotMatch(resizedPath, /NaN|undefined|Infinity/);
  assert.equal(root.dataset.session, session);
  assert.equal(root.dataset.playing, 'false');
  assert.equal(view.frames.size, 0);

  view.observers.intersection[0].callback([{ isIntersecting: true }]);
  assert.equal(root.dataset.playing, 'true');
  ecosystem.rect = size(820, 640);
  view.observers.resize[0].callback([{ target: ecosystem, contentRect: ecosystem.rect }]);
  assert.equal(svg.getAttribute('viewBox'), '0 0 740 900');
  await view.frame(96);
  assert.equal(svg.getAttribute('viewBox'), '0 0 820 640');
  assert.doesNotMatch(route.getAttribute('d'), /NaN|undefined|Infinity/);
  assert.equal(root.dataset.session, session);
});

test('the motion font watcher waits for the available font set and refreshes only on completion', async t => {
  const { view, motion } = await motionFixture(t, 'fonts');
  const fonts = new EventTarget();
  const readiness = Promise.withResolvers();
  fonts.ready = readiness.promise;
  view.beforeRestore(() => readiness.resolve(fonts));
  const refreshes = [];
  const refresh = event => refreshes.push(event.type);

  assert.equal(motion.watchStoryFonts(undefined, refresh), undefined);
  const ready = motion.watchStoryFonts(fonts, refresh);
  assert.equal(ready, readiness.promise);
  fonts.dispatchEvent(new Event('loading'));
  fonts.dispatchEvent(new Event('loadingerror'));
  assert.deepEqual(refreshes, []);

  readiness.resolve(fonts);
  assert.equal(await ready, fonts);
  fonts.dispatchEvent(new Event('loadingdone'));
  assert.deepEqual(refreshes, ['loadingdone']);
});

test('already-loaded incoming story icons finish the handoff before playback resumes', async t => {
  const { view, root } = await motionFixture(t, 'cached-icons');
  const story = view.document.querySelector('#session-story');
  const initial = root.dataset.session;
  view.observers.intersection[0].callback([{ isIntersecting: true }]);
  await view.frame(32);
  await view.frame(30_000);
  const changing = view.document.querySelectorAll('.flow-node.is-changing');
  assert.ok(changing.length > 0);
  const icons = changing.map(node => ({ current: node.querySelector('[data-icon-current]'),
    incoming: node.querySelector('[data-icon-next]') }));
  assert.ok(icons.every(({ current, incoming }) => incoming.complete && incoming.naturalWidth > 0 && current.src !== incoming.src));
  assert.equal(story.classList.contains('is-transitioning'), true);
  assert.equal(root.dataset.playing, 'false');

  await view.advance(459);
  assert.equal(root.dataset.session, initial);
  await view.advance(1);
  assert.ok(icons.every(({ current, incoming }) => current.src === incoming.src));
  assert.notEqual(root.dataset.session, initial);
  assert.equal(story.classList.contains('is-transitioning'), false);
  assert.equal(root.dataset.playing, 'false');
  await view.advance(220);
  assert.equal(root.dataset.playing, 'true');
});
