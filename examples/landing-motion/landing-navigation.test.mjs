import assert from 'node:assert/strict';
import test from 'node:test';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';
import { createGestureController, installLandingNavigation, isAtDocumentTop, isIgnoredGestureTarget, isUpwardSwipe, isUpwardWheel } from './landing-navigation.js';

const point = (x, y) => ({ clientX: x, clientY: y });
const plainTarget = { closest: () => null };
const linkTarget = { closest: selector => selector.includes('a') ? {} : null };
const controller = (options = {}) => {
  const paths = [];
  return { paths, gestures: createGestureController({ navigate: path => paths.push(path), atTop: () => true, schedule: () => 1, clearTimer: () => {}, ...options }) };
};

test('qualifies deliberate upward touch swipes only', () => {
  assert.equal(isUpwardSwipe({ startX: 100, startY: 240, endX: 106, endY: 160 }), true);
  assert.equal(isUpwardSwipe({ startX: 100, startY: 240, endX: 160, endY: 200 }), false);
  assert.equal(isUpwardSwipe({ startX: 100, startY: 160, endX: 100, endY: 240 }), false);
});

test('qualifies vertical upward wheel movement and requires the document top', () => {
  assert.equal(isUpwardWheel({ deltaX: 0, deltaY: -48 }), true);
  assert.equal(isUpwardWheel({ deltaX: 52, deltaY: -20 }), false);
  assert.equal(isUpwardWheel({ deltaX: 0, deltaY: 24 }), false);
  assert.equal(isAtDocumentTop(0, 0), true);
  assert.equal(isAtDocumentTop(1, 0), false);
});

test('resets wheel accumulation for reverse, ignored, and off-top events', () => {
  const { paths, gestures } = controller();
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -50, ctrlKey: false });
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: 100, ctrlKey: false });
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -22, ctrlKey: false });
  assert.deepEqual(paths, []);
  const second = controller();
  second.gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -50, ctrlKey: false });
  second.gestures.onWheel({ target: linkTarget, deltaX: 0, deltaY: -50, ctrlKey: false });
  second.gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -22, ctrlKey: false });
  assert.deepEqual(second.paths, []);
});

test('clears a pending single touch when a multi-touch gesture begins', () => {
  const { paths, gestures } = controller();
  gestures.onTouchStart({ target: plainTarget, touches: [point(100, 240)] });
  gestures.onTouchStart({ target: plainTarget, touches: [point(100, 240), point(120, 220)] });
  gestures.onTouchEnd({ changedTouches: [point(100, 150)] });
  assert.deepEqual(paths, []);
});

test('opens Explore once for one completed eligible upward touch gesture', () => {
  const { paths, gestures } = controller();
  gestures.onTouchStart({ target: plainTarget, touches: [point(100, 240)] });
  gestures.onTouchEnd({ changedTouches: [point(104, 160)] });
  assert.deepEqual(paths, ['/explore']);
  gestures.onTouchEnd({ changedTouches: [point(104, 160)] });
  assert.deepEqual(paths, ['/explore']);
});

test('protects anchors and header controls from gesture navigation', () => {
  assert.equal(isIgnoredGestureTarget(linkTarget), true);
  const { paths, gestures } = controller();
  gestures.onTouchStart({ target: linkTarget, touches: [point(100, 240)] });
  gestures.onTouchEnd({ changedTouches: [point(100, 150)] });
  assert.deepEqual(paths, []);
});

test('refuses shortcut, non-top and cancelled gestures without retaining a pending navigation', () => {
  const clearCalls = [];
  const { paths, gestures } = controller({ atTop: () => false, clearTimer: value => clearCalls.push(value) });
  gestures.onTouchStart({ target: plainTarget, touches: [point(100, 240)] });
  gestures.onTouchEnd({ changedTouches: [point(100, 150)] });
  gestures.onTouchStart({ target: plainTarget, touches: [point(100, 240)] });
  gestures.onTouchCancel();
  gestures.onTouchEnd({ changedTouches: [point(100, 150)] });
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -90, ctrlKey: true });
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -90, ctrlKey: false });
  assert.deepEqual(paths, []);
  assert.equal(clearCalls.length, 2);
});

test('opens Explore only after accumulated wheel intent and resets stale accumulation', () => {
  let reset;
  const cleared = [];
  const { paths, gestures } = controller({
    schedule: callback => { reset = callback; return 'owned-timer'; },
    clearTimer: value => cleared.push(value),
  });
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -40, ctrlKey: false });
  assert.deepEqual(paths, []);
  assert.equal(typeof reset, 'function');
  reset();
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -40, ctrlKey: false });
  assert.deepEqual(paths, []);
  gestures.onWheel({ target: plainTarget, deltaX: 0, deltaY: -40, ctrlKey: false });
  assert.deepEqual(paths, ['/explore']);
  assert.ok(cleared.includes('owned-timer'));
});

test('a single strong upward wheel movement navigates only when it is an ordinary gesture', () => {
  const { paths, gestures } = controller();
  const pageWheel = { target: plainTarget, deltaX: 0, deltaY: -92 };
  gestures.onWheel({ ...pageWheel, ctrlKey: true });
  assert.deepEqual(paths, []);
  gestures.onWheel({ ...pageWheel, target: linkTarget });
  gestures.onWheel({ ...pageWheel, deltaY: 92 });
  assert.deepEqual(paths, []);
  gestures.onWheel(pageWheel);
  assert.deepEqual(paths, ['/explore']);
  gestures.onWheel(pageWheel);
  assert.deepEqual(paths, ['/explore']);
});

test('the landing installer is inert without a document and binds each live page only once', t => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.doesNotThrow(installLandingNavigation);

  const view = browser(t, { html: '<main id="surface"></main>' });
  const page = view.document;
  const listener = t.mock.method(page, 'addEventListener');
  const prompts = [];
  view.location.assign = path => prompts.push(path);
  installLandingNavigation();
  installLandingNavigation();
  const registrations = listener.mock.calls.map(({ arguments: [name, , options] }) => [name, options]);
  assert.deepEqual(registrations, ['touchstart', 'touchend', 'touchcancel', 'wheel'].map(name => [name, { passive: true }]));

  const surface = page.querySelector('#surface');
  view.event(page, 'wheel', { target: surface, deltaY: -95 });
  view.event(page, 'wheel', { target: surface, deltaY: -95 });
  assert.deepEqual(prompts, ['/explore']);
});
