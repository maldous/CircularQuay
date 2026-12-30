import test from 'node:test';
import assert from 'node:assert/strict';
import { initialiseBrowserServices, normaliseBrowserServiceConfig } from './browser-services.js';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';

const qualifiedSentry = {
  mode: 'qualified',
  services: {
    sentry: {
      enabled: true,
      configured: true,
      state: 'independently verified',
      qualifiedSurfaces: ['public-landing'],
      consentPurpose: 'technical-diagnostics',
      config: {
        origin: 'https://circularquay.aldous.info',
        projectId: 'cq-browser',
        release: 'candidate-1',
        rawError: 'must be dropped',
      },
    },
  },
};

test('preview emits no events before consent', () => {
  const events = [];
  const api = initialiseBrowserServices({ surface: 'public-landing' });
  assert.equal(api.registerAdapter('sentry', { start: event => events.push(event) }), false);
  assert.equal(api.emitDiagnostic({ serviceId: 'sentry', code: 'service_initialised' }), false);
  assert.deepEqual(events, []);
});

test('unqualified or unsuitable surfaces fail closed', () => {
  const events = [];
  const api = initialiseBrowserServices({ surface: 'app-account', config: qualifiedSentry });
  assert.equal(api.registerAdapter('sentry', { start: event => events.push(event) }), false);
  assert.equal(api.setConsent({ purpose: 'technical-diagnostics', granted: true }), true);
  assert.equal(api.emitDiagnostic({ serviceId: 'sentry', code: 'service_initialised' }), false);
  assert.deepEqual(events, []);
});

test('a public service requires both a project identifier and a release', () => {
  assert.equal(normaliseBrowserServiceConfig(qualifiedSentry).services.sentry.configured, true);
  for (const field of ['projectId', 'release']) {
    const candidate = structuredClone(qualifiedSentry);
    delete candidate.services.sentry.config[field];
    const service = normaliseBrowserServiceConfig(candidate).services.sentry;
    assert.equal(service.config, null, field);
    assert.equal(service.configured, false, field);
  }
});

test('consent without a purpose leaves the preview inactive', () => {
  const api = initialiseBrowserServices({ surface: 'public-landing', config: qualifiedSentry });
  assert.equal(api.setConsent({ granted: true }), false);
  assert.deepEqual(api.status().active, []);
  api.dispose();
});

test('configured state alone is not a verified service capability', () => {
  const events = [];
  const config = structuredClone(qualifiedSentry);
  config.services.sentry.state = 'configured';
  const api = initialiseBrowserServices({ surface: 'public-landing', config });
  api.setConsent({ purpose: 'technical-diagnostics', granted: true });
  assert.equal(api.registerAdapter('sentry', { start: event => events.push(event) }), false);
  assert.deepEqual(events, []);
});

test('unknown properties and error text are dropped from adapter payloads', () => {
  const config = normaliseBrowserServiceConfig(qualifiedSentry);
  assert.deepEqual(Object.keys(config.services.sentry.config).sort((left, right) => left.localeCompare(right, 'en')), ['origin', 'projectId', 'release']);
  const events = [];
  const api = initialiseBrowserServices({ surface: 'public-landing', config: qualifiedSentry });
  assert.equal(api.registerAdapter('sentry', { start: event => events.push(event), event: event => events.push(event) }), false);
  assert.equal(api.setConsent({ purpose: 'technical-diagnostics', granted: true }), true);
  assert.equal(api.registerAdapter('sentry', { start: event => events.push(event), event: event => events.push(event) }), true);
  assert.equal(api.emitDiagnostic({ serviceId: 'sentry', code: 'service_initialised', rawError: 'secret', url: 'https://private.example' }), true);
  assert.deepEqual(events, [
    { type: 'cq-browser-service', code: 'service_initialised' },
    { type: 'cq-browser-service', code: 'service_initialised' },
  ]);
});

test('consent withdrawal stops future events and disposal is idempotent', () => {
  const events = [];
  const api = initialiseBrowserServices({ surface: 'public-landing', config: qualifiedSentry });
  api.setConsent({ purpose: 'technical-diagnostics', granted: true });
  api.registerAdapter('sentry', {
    start: event => events.push(event.code),
    stop: event => events.push(event.code),
    event: event => events.push(event.code),
  });
  assert.equal(api.emitDiagnostic({ serviceId: 'sentry', code: 'service_initialised' }), true);
  api.setConsent({ purpose: 'technical-diagnostics', granted: false });
  assert.equal(api.emitDiagnostic({ serviceId: 'sentry', code: 'service_initialised' }), false);
  api.dispose(); api.dispose();
  assert.deepEqual(events, ['service_initialised', 'service_initialised', 'consent_withdrawn']);
});

test('a failing in-memory diagnostic callback leaves later delivery and withdrawal available', () => {
  const api = initialiseBrowserServices({ surface: 'public-landing', config: qualifiedSentry });
  const consent = { purpose: 'technical-diagnostics', granted: true };
  const diagnostic = { serviceId: 'sentry', code: 'service_initialised' };
  const events = [];
  let calls = 0;
  assert.equal(api.setConsent(consent), true);
  assert.equal(api.registerAdapter('sentry', {
    event(event) {
      calls += 1;
      if (calls === 1) throw Error('Synthetic callback failure');
      events.push(event);
    },
  }), true);
  assert.equal(api.emitDiagnostic(diagnostic), true);
  assert.deepEqual(events, []);
  assert.equal(api.emitDiagnostic(diagnostic), true);
  assert.deepEqual(events, [{ type: 'cq-browser-service', code: 'service_initialised' }]);
  assert.equal(api.setConsent({ ...consent, granted: false }), true);
  assert.equal(api.emitDiagnostic(diagnostic), false);
  assert.equal(calls, 2);
});

test('auth and landing previews bind their own page lifecycle', async t => {
  const view = browser(t);
  view.document.body.classList.add('login-page');
  const { browserServices, mountSiteServices } = await import('./site-services.js');
  const landingLifecycle = new EventTarget();
  const landing = mountSiteServices({ body: view.document.createElement('body') }, landingLifecycle);
  const consent = { purpose: 'technical-diagnostics', granted: true };

  assert.equal(browserServices.status().surface, 'auth-page');
  assert.equal(landing.status().surface, 'public-landing');
  assert.equal(browserServices.status().preview, true);
  assert.equal(landing.status().preview, true);
  view.event(view.window, 'pagehide');
  assert.equal(browserServices.setConsent(consent), false);
  assert.equal(landing.setConsent(consent), true);
  landingLifecycle.dispatchEvent(new Event('pagehide'));
  assert.equal(landing.setConsent(consent), false);
});
