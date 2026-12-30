import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';
import { mountMotion } from './motion.js';
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
async function fixture(t, { reduced = false, failImages = false, sparse = false, malformedVariants = false, fontsAvailable = true, omitConnections = false, omitHub = false, omitStoryPart } = {}) {
  const html = sparse ? '<section class="journey"><div class="ecosystem"></div></section>' : await readFile(new URL('./index.html', import.meta.url), 'utf8');
  const x = browser(t, { html }); const root = x.document.documentElement; root.lang = 'en'; root.dataset.reducedMotion = String(reduced);
  if (omitConnections) x.document.querySelector('.journey-connections').remove();
  if (omitHub) x.document.querySelector('.hub-disc').remove();
  if (omitStoryPart) x.document.querySelector(`[data-story-${omitStoryPart}]`).remove();
  if (!fontsAvailable) delete x.document.fonts;
  if (failImages) x.document.imageFailures.add('*');
  const ecosystem = x.document.querySelector('.ecosystem'); ecosystem.rect = rect(0, 0, 1000, 600);
  if (malformedVariants) {
    const node = x.document.querySelector('.flow-node');
    node.dataset.node = 'synthetic-malformed-variants';
    node.dataset.variants = '{not-json';
  }
  const hub = x.document.querySelector('.hub-disc'); if (hub) hub.rect = rect(450, 250, 100, 100);
  for (const [index, node] of x.document.querySelectorAll('.flow-node').entries()) node.rect = rect(['identity', 'identity-2', 'local', 'remote'].includes(node.dataset.node) ? 20 : 820, 50 + index % 4 * 120, 150, 75);
  for (const [index, node] of x.document.querySelectorAll('.optional-node').entries()) { const top = ['age', 'kms', 'signed'].includes(node.dataset.optional); node.rect = rect(180 + index % 3 * 300, top ? 70 : 470, 100, 50); const face = node.querySelector('.optional-face'); if (face) face.rect = { ...node.rect }; }
  t.mock.method(Math, 'random', () => 0.23);
  mountMotion(x.document);
  await x.drain(); await x.frame(0); await x.frame(16); await x.drain();
  const visibility = value => { for (const observer of x.observers.intersection) observer.callback([{ isIntersecting: value }]); };
  x.beforeRestore(() => { x.document.hidden = true; x.event(x.document, 'visibilitychange'); });
  return { ...x, root, ecosystem, visibility };
}

test('the real referenced-story first scene completes normalization, layout readiness and bounded geometry', async t => {
  const x = await fixture(t);
  const markers = x.document.querySelectorAll('.flow-marker');
  mountMotion(x.document);
  assert.deepEqual(x.document.querySelectorAll('.flow-marker'), markers);
  assert.equal(x.observers.intersection.length, 1);
  assert.equal(x.observers.resize.length, 1);
  // Regression: the old .map(normalise) used a nonexistent binding and the
  // outer catch silently left this actual first scene unready.
  assert.equal(x.root.dataset.layoutReady, 'true');
  assert.equal(x.document.querySelector('.journey').getAttribute('aria-busy'), 'false');
  assert.ok(x.document.querySelectorAll('.story-word-base').length > 5);
  assert.ok(x.document.querySelectorAll('.story-product').length > 0);
  assert.match(x.document.querySelector('#session-story').style.height, /^\d+px$/);
  for (const path of x.document.querySelectorAll('[data-route], [data-optional-route]')) { assert.match(path.getAttribute('d'), /^M/); assert.doesNotMatch(path.getAttribute('d'), /NaN|undefined|Infinity/); }
  assert.equal(x.root.dataset.playing, 'false'); x.visibility(true); assert.equal(x.root.dataset.playing, 'true');
  await x.frame(32); await x.frame(96); assert.ok(x.document.querySelectorAll('.flow-marker').length > 0);
});

for (const missing of ['window', 'journey']) {
  test(`mount waits for the ${missing} and succeeds when that document is ready`, async t => {
    const x = browser(t, { html: '<section class="journey"><div class="ecosystem"></div></section>' });
    const { document, window } = x;
    const root = document.documentElement;
    const journey = document.querySelector('.journey');
    const container = journey.parentNode;
    root.dataset.reducedMotion = 'true';
    const IntersectionObserver = window.IntersectionObserver;
    window.IntersectionObserver = class extends IntersectionObserver {
      observe(target) {
        assert.ok(target, 'observation requires a journey element');
        super.observe(target);
      }
    };

    if (missing === 'window') document.defaultView = null;
    else journey.remove();
    mountMotion(document);
    assert.equal(root.dataset.layoutReady, undefined);
    assert.equal(journey.getAttribute('aria-busy'), null);
    assert.equal(x.observers.resize.length, 0);
    assert.equal(x.observers.intersection.length, 0);

    if (missing === 'window') document.defaultView = window;
    else container.append(journey);
    mountMotion(document);
    assert.equal(journey.getAttribute('aria-busy'), 'true');
    assert.deepEqual(x.observers.intersection[0].nodes, [journey]);
    assert.equal(x.observers.resize.length, 1);
    await x.drain();
    await x.frame(0);
    await x.frame(16);
    assert.equal(root.dataset.layoutReady, 'true');
    assert.equal(journey.getAttribute('aria-busy'), 'false');
    assert.equal(root.dataset.playing, 'false');
  });
}

test('focus, Escape, intersection and visibility gates pause and resume the same synthetic scene', async t => {
  const x = await fixture(t); x.visibility(true); await x.frame(32); await x.frame(1000);
  const session = x.root.dataset.session; const journey = x.document.querySelector('.journey');
  x.event(journey, 'focusin'); assert.equal(x.root.dataset.playing, 'false'); assert.equal(x.frames.size, 0);
  x.event(journey, 'focusout'); assert.equal(x.root.dataset.playing, 'true');
  x.event(x.document, 'keydown', { key: 'Escape', defaultPrevented: true }); assert.equal(x.root.dataset.playing, 'true');
  x.event(x.document, 'keydown', { key: 'Escape' }); assert.equal(x.root.dataset.playing, 'false');
  x.event(x.document, 'keydown', { key: 'Escape' }); assert.equal(x.root.dataset.playing, 'true');
  x.document.hidden = true; x.event(x.document, 'visibilitychange'); assert.equal(x.root.dataset.playing, 'false');
  x.document.hidden = false; x.event(x.document, 'visibilitychange'); assert.equal(x.root.dataset.playing, 'true');
  x.visibility(false); assert.equal(x.root.dataset.playing, 'false'); x.visibility(true); assert.equal(x.root.dataset.session, session);
});

test('all actual story legs reveal, settle and rotate with explicit image/timer boundaries', async t => {
  const x = await fixture(t); x.visibility(true); const sessions = new Set([x.root.dataset.session]);
  for (let time = 32; time <= 90000; time += 500) { await x.frame(time); await x.advance(500); sessions.add(x.root.dataset.session); }
  assert.ok(sessions.size > 1, 'completed real scenario advances through queued icon transition');
  assert.equal(x.document.querySelector('#session-story').dataset.storyReady, 'true');
  assert.ok(x.document.querySelectorAll('.story-word-reveal').some(word => /%$/.test(word.style['--reveal'])));
  assert.ok(x.document.querySelectorAll('.flow-node').some(node => Boolean(node.dataset.integrationId)));
  assert.ok(x.frames.size <= 2); assert.ok(x.timers.size <= 16);
});

test('reduced motion renders a complete static story and switching back preserves manual pause rules', async t => {
  const x = await fixture(t, { reduced: true }); x.visibility(true);
  assert.equal(x.root.dataset.layoutReady, 'true'); assert.equal(x.root.dataset.playing, 'false'); assert.equal(x.frames.size, 0);
  assert.equal(x.document.querySelector('.journey').classList.contains('is-delivered'), true);
  assert.ok(x.document.querySelectorAll('.story-clause').every(node => node.dataset.state === 'complete'));
  x.root.dataset.reducedMotion = 'false'; x.event(x.window, 'appearance:reduced-motion'); assert.equal(x.root.dataset.playing, 'true');
  await x.frame(100); await x.frame(1500); x.root.dataset.reducedMotion = 'true'; x.event(x.window, 'appearance:reduced-motion'); await x.drain(); assert.equal(x.root.dataset.playing, 'false');
});

test('reducing motion stops an already queued frame while static icons load', async t => {
  const x = await fixture(t);
  x.visibility(true);
  await x.frame(32);
  await x.frame(96);
  const story = x.document.querySelector('#session-story');
  const marker = x.document.querySelectorAll('.flow-marker').find(item => item.style.display === '');
  const position = marker.getAttribute('transform');
  const session = story.dataset.session;
  const step = story.dataset.step;
  assert.match(position, /^translate\(/);
  assert.equal(x.frames.size, 1);

  const pending = [];
  const SyntheticImage = x.window.Image;
  x.window.Image = class extends SyntheticImage {
    set src(value) { pending.push(() => { super.src = value; }); }
  };
  x.root.dataset.reducedMotion = 'true';
  x.event(x.window, 'appearance:reduced-motion');
  assert.ok(pending.length > 0);

  await x.frame(20000);
  assert.equal(x.frames.size, 0);
  assert.equal(story.dataset.session, session);
  assert.equal(story.dataset.step, step);
  assert.equal(marker.getAttribute('transform'), position);
  assert.equal(x.document.querySelector('.journey').classList.contains('is-delivered'), false);

  for (const load of pending) load();
  await x.drain();
  assert.equal(x.root.dataset.playing, 'false');
  assert.equal(x.frames.size, 0);
  assert.equal(marker.style.display, 'none');
  assert.equal(x.document.querySelector('.journey').classList.contains('is-delivered'), true);
});

test('restoring motion before static icons load keeps the current animated story', async t => {
  const x = await fixture(t);
  x.visibility(true);
  await x.frame(32);
  await x.frame(3100);
  const story = x.document.querySelector('#session-story');
  const journey = x.document.querySelector('.journey');
  const started = { session: story.dataset.session, step: story.dataset.step, text: story.textContent };
  assert.ok(Number(started.step) > 0);
  assert.equal(journey.classList.contains('is-delivered'), false);

  const pending = [];
  const SyntheticImage = x.window.Image;
  x.window.Image = class extends SyntheticImage {
    set src(value) { pending.push(() => { super.src = value; }); }
  };
  x.root.dataset.reducedMotion = 'true';
  x.event(x.window, 'appearance:reduced-motion');
  assert.ok(pending.length > 0);
  x.root.dataset.reducedMotion = 'false';
  x.event(x.window, 'appearance:reduced-motion');
  assert.equal(x.root.dataset.playing, 'true');

  for (const load of pending.splice(0)) load();
  await x.drain();
  assert.deepEqual({ session: story.dataset.session, step: story.dataset.step, text: story.textContent }, started);
  assert.equal(journey.classList.contains('is-delivered'), false);
  assert.equal(x.root.dataset.playing, 'true');
  assert.equal(x.frames.size, 1);
  await x.frame(3200);
  await x.frame(5300);
  assert.equal(story.dataset.session, started.session);
  assert.ok(Number(story.dataset.step) > Number(started.step));

  x.root.dataset.reducedMotion = 'true';
  x.event(x.window, 'appearance:reduced-motion');
  assert.ok(pending.length > 0);
  for (const load of pending.splice(0)) load();
  await x.drain();
  assert.equal(x.root.dataset.playing, 'false');
  assert.equal(journey.classList.contains('is-delivered'), true);
  assert.equal(x.frames.size, 0);
});

test('resizing, language and font events reserve only owned measurement nodes and refresh finite paths', async t => {
  const x = await fixture(t); const count = x.document.querySelectorAll('#session-story').length;
  x.ecosystem.rect = rect(0, 0, 800, 900); x.event(x.window, 'resize'); await x.frame(100);
  x.root.lang = 'ar'; x.event(x.window, 'localechange'); await x.frame(120);
  x.event(x.document.fonts, 'loadingdone'); await x.frame(140);
  for (const observer of x.observers.resize) observer.callback([]);
  assert.equal(x.document.querySelectorAll('#session-story').length, count);
  assert.ok(!x.document.body.children.some(node => node.style.left === '-10000px'));
  const graphic = x.document.querySelector('.journey-connections');
  assert.equal(graphic.getAttribute('viewBox'), '0 0 800 900');

  const story = x.document.querySelector('#session-story');
  story.querySelector('[data-story-alternative]').remove();
  story.rect = rect(0, 0, 640, 120);
  x.ecosystem.rect = rect(0, 0, 640, 720);
  x.event(x.window, 'resize'); await x.frame(180);
  assert.equal(graphic.getAttribute('viewBox'), '0 0 640 720');
  assert.equal(x.root.dataset.layoutReady, 'true');
  assert.ok(!x.document.body.children.some(node => node.style.left === '-10000px'));
});

test('focus and visibility changes cannot restart the frame loop during a story handoff', async t => {
  const x = await fixture(t);
  const story = x.document.querySelector('#session-story');
  const journey = x.document.querySelector('.journey');
  const session = story.dataset.session;
  const pending = [];
  const SyntheticImage = x.window.Image;
  x.window.Image = class extends SyntheticImage {
    set src(value) { pending.push(() => { super.src = value; }); }
  };
  x.visibility(true);
  await x.frame(32);
  await x.frame(100000);
  assert.equal(story.classList.contains('is-transitioning'), true);
  assert.ok(pending.length > 0);
  const queued = pending.length;
  x.event(journey, 'focusin');
  x.visibility(false);
  x.event(journey, 'focusout');
  x.visibility(true);
  await x.frame(100500);
  assert.equal(x.root.dataset.playing, 'false');
  assert.equal(x.frames.size, 0);
  assert.equal(pending.length, queued);
  assert.equal(story.dataset.session, session);

  for (const load of pending) load();
  await x.drain();
  await x.advance(500);
  await x.advance(250);
  assert.equal(story.classList.contains('is-transitioning'), false);
  assert.equal(x.root.dataset.playing, 'true');
  assert.equal(x.frames.size, 1);
});

test('image failure takes the real static fallback and later failed transitions release pending state', async t => {
  const x = await fixture(t, { failImages: true }); assert.equal(x.root.dataset.layoutReady, 'true');
  assert.equal(x.document.querySelector('.journey').getAttribute('aria-busy'), 'false'); assert.ok(x.document.querySelectorAll('.story-clause').length);
  x.document.imageFailures.clear(); x.visibility(true);
  for (let time = 32; time <= 40000; time += 1000) { await x.frame(time); await x.advance(1000); }
  x.document.imageFailures.add('*'); for (let time = 41000; time <= 80000; time += 1000) { await x.frame(time); await x.advance(1000); }
  assert.equal(x.document.querySelector('#session-story').classList.contains('is-transitioning'), false); assert.ok(x.frames.size <= 2);
});

test('a queued icon handoff fails closed after successful preload and releases the pending transition', async t => {
  const x = await fixture(t); x.visibility(true);
  const OriginalImage = x.window.Image;
  x.window.Image = class extends OriginalImage {
    constructor() {
      super();
      Object.defineProperty(this, 'onload', {
        configurable: true,
        get: () => this.wrappedOnload,
        set: handler => {
          this.wrappedOnload = (...args) => {
            handler?.(...args);
            x.document.imageFailures.add('*');
          };
        },
      });
    }
  };
  const session = x.root.dataset.session;
  for (let time = 32; time <= 30000 && !x.document.imageFailures.has('*'); time += 500) {
    await x.frame(time); await x.advance(500);
  }
  assert.equal(x.document.imageFailures.has('*'), true);
  await x.drain();
  assert.equal(x.root.dataset.session, session);
  assert.equal(x.document.querySelector('#session-story').classList.contains('is-transitioning'), false);
});

test('duplicate load notifications leave one cached icon handoff per changing node', async t => {
  const x = await fixture(t);
  const story = x.document.querySelector('#session-story');
  const initial = x.root.dataset.session;
  x.visibility(true);
  await x.frame(32);
  await x.frame(30_000);

  const changing = x.document.querySelectorAll('.flow-node.is-changing');
  assert.ok(changing.length > 0);
  const handoffs = () => [...x.timers.values()].filter(timer => timer.delay === 460).length;
  assert.equal(handoffs(), changing.length);
  for (const node of changing) {
    const incoming = node.querySelector('[data-icon-next]');
    assert.equal(incoming.complete, true);
    assert.ok(incoming.naturalWidth > 0);
    x.event(incoming, 'load');
    x.event(incoming, 'load');
  }
  await x.drain();
  assert.equal(handoffs(), changing.length);
  assert.equal(x.root.dataset.session, initial);
  assert.equal(story.classList.contains('is-transitioning'), true);

  await x.advance(460);
  assert.equal(handoffs(), 0);
  assert.ok(changing.every(node => node.querySelector('[data-icon-current]').src === node.querySelector('[data-icon-next]').src));
  assert.notEqual(x.root.dataset.session, initial);
  assert.equal(story.classList.contains('is-transitioning'), false);
  await x.advance(220);
  assert.equal(x.root.dataset.playing, 'true');
  assert.equal(x.frames.size, 1);
});

test('optional absent presentation nodes do not invent a provider action or require an SVG implementation', async t => {
  const x = await fixture(t, { sparse: true, reduced: true });
  assert.equal(x.root.dataset.layoutReady, 'true'); assert.equal(x.root.dataset.playing, 'false');
  assert.equal(x.document.querySelector('.flow-marker'), null); assert.equal(x.sources.length, 0);
});

test('the static story remains readable when its connection graphic is missing', async t => {
  const x = await fixture(t, { reduced: true, omitConnections: true });
  const story = x.document.querySelector('#session-story');
  assert.equal(x.document.querySelector('.journey-connections'), null);
  assert.equal(x.document.querySelector('.flow-marker'), null);
  assert.equal(x.root.dataset.layoutReady, 'true');
  assert.equal(x.document.querySelector('.journey').getAttribute('aria-busy'), 'false');
  assert.equal(story.getAttribute('aria-hidden'), null);
  assert.match(story.style.height, /^\d+px$/);
  const clauses = story.querySelectorAll('.story-clause');
  assert.ok(clauses.length > 0);
  assert.ok(clauses.every(clause => clause.dataset.state === 'complete'));
});

test('the static story remains complete without a center hub and retains the shipped geometry', async t => {
  const x = await fixture(t, { reduced: true, omitHub: true });
  const story = x.document.querySelector('#session-story');
  const graphic = x.document.querySelector('.journey-connections');
  assert.equal(x.document.querySelector('.hub-disc'), null);
  assert.equal(graphic.getAttribute('viewBox'), '0 0 760 660');
  const markers = graphic.querySelectorAll('.flow-marker');
  assert.ok(markers.length > 0);
  assert.ok(markers.every(marker => marker.style.display === 'none'));
  assert.equal(x.root.dataset.layoutReady, 'true');
  assert.equal(x.root.dataset.playing, 'false');
  assert.equal(story.getAttribute('aria-hidden'), null);
  const clauses = story.querySelectorAll('.story-clause');
  assert.ok(clauses.length > 0);
  assert.ok(clauses.every(clause => clause.dataset.state === 'complete'));
});

for (const part of ['clauses', 'alternative']) {
  test(`the static scene stays ready without its ${part} story element`, async t => {
    const x = await fixture(t, { reduced: true, omitStoryPart: part });
    const story = x.document.querySelector('#session-story');
    assert.equal(x.root.dataset.layoutReady, 'true');
    assert.equal(x.root.dataset.playing, 'false');
    assert.equal(x.document.querySelector('.journey').getAttribute('aria-busy'), 'false');
    assert.equal(story.getAttribute('aria-hidden'), null);
    assert.equal(story.querySelector(`[data-story-${part}]`), null);
    assert.ok(story.querySelector('[data-story-prefix]').textContent);
    if (part === 'clauses') {
      assert.equal(story.querySelector('[data-story-alternative]').dataset.state, 'complete');
    } else {
      const clauses = story.querySelectorAll('.story-clause');
      assert.ok(clauses.length > 0);
      assert.ok(clauses.every(clause => clause.dataset.state === 'complete'));
    }
    assert.equal(x.document.querySelector('.journey-connections').getAttribute('viewBox'), '0 0 1000 600');
    assert.ok(!x.document.body.children.some(node => node.style.left === '-10000px'));
  });
}

test('a static landing scene remains ready when the browser has no Fonts API', async t => {
  const x = await fixture(t, { sparse: true, reduced: true, fontsAvailable: false });
  assert.equal(x.document.fonts, undefined);
  assert.equal(x.root.dataset.layoutReady, 'true');
  assert.equal(x.document.querySelector('.journey').getAttribute('aria-busy'), 'false');
  assert.equal(x.root.dataset.playing, 'false');
  assert.equal(x.sources.length, 0);
});

test('malformed retained variant metadata falls back without preventing the synthetic scene', async t => {
  const x = await fixture(t, { malformedVariants: true, reduced: true });
  assert.equal(x.root.dataset.layoutReady, 'true');
  assert.equal(x.document.querySelector('.journey').getAttribute('aria-busy'), 'false');
  assert.equal(x.root.dataset.playing, 'false');
});
