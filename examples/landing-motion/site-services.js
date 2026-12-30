import { initialiseBrowserServices } from './browser-services.js';
import { SURFACES } from './service-config.js';

export function mountSiteServices(page, lifecycle) {
  const surface = page.body.classList.contains('login-page') ? SURFACES.AUTH_PAGE : SURFACES.PUBLIC_LANDING;
  const services = initialiseBrowserServices({ surface });
  lifecycle.addEventListener('pagehide', () => services.dispose(), { once: true });
  return services;
}

export const browserServices = mountSiteServices(document, window);
