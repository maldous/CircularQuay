import { exploreHomeMarkup } from './explore-navigation.js';

export function renderLandingExplore(root) {
  const mount = root.querySelector('[data-explore-menu]');
  if (mount) mount.innerHTML = exploreHomeMarkup({ compact: true });
}

renderLandingExplore(document);
