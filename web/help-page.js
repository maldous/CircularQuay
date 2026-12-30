import { installPresentation } from './presentation.js';
import { mountHelp } from './help.js';

// Standalone Help accepts catalog identifiers. Application routes and
// malformed fragments leave the catalog open without a selected article.
export function topicFromHash(hash) {
  return /^#[a-z][a-z0-9.-]{0,100}$/.test(hash) ? hash.slice(1) : '';
}

installPresentation();
const root = document.querySelector('#help-page');
root.lang = 'en';
const viewer = mountHelp(root, { topic: topicFromHash(location.hash), standalone: true });
viewer.focus();
