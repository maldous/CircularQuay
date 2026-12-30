const arrow = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15m-6-6 6 6-6 6"/></svg>';

export const navigationGroups = [
  { id: 'how-it-works', title: 'How it works', description: 'Understand the policy, trust boundary and product shape before you connect anything.', shortDescription: 'Identity, encryption and applications.', featured: ['readme', 'docs-product-guide', 'docs-architecture'], documents: ['readme', 'docs-product-guide', 'docs-architecture', 'docs-comparison', 'docs-readme', 'docs-adr-0001-language-and-assurance', 'docs-assets-readme'] },
  { id: 'start-a-workload', title: 'Start a workload', description: 'Run a first workload, shape its configuration and automate the path to delivery.', shortDescription: 'Your first local or connected workload.', featured: ['docs-getting-started', 'docs-configuration', 'docs-commands'], documents: ['docs-getting-started', 'docs-configuration', 'docs-commands', 'docs-configuration-repositories', 'docs-composition-reference', 'docs-configuration-governance', 'docs-platform-support'] },
  { id: 'connect-your-tools', title: 'Connect your tools', description: 'Bring providers, SDKs, platforms and agent clients into one explicit connection model.', shortDescription: 'Providers, SDKs, platforms and agents.', featured: ['docs-integrations', 'docs-providers', 'docs-sdks'], documents: ['docs-integrations', 'docs-providers', 'docs-sdks', 'sdk-go-readme', 'sdk-typescript-readme', 'sdk-python-readme', 'sdk-conformance-readme', 'docs-integrations-cloud-provider-validation', 'docs-integrations-compatibility-gateway', 'docs-enterprise-integration', 'docs-hosted-identity', 'docs-integrations-identity-and-provider-fixtures', 'docs-integrations-supply-chain', 'docs-agent-integrations', 'docs-agent-onboarding', 'docs-runtime-boundaries'] },
  { id: 'set-access-rules', title: 'Set access rules', description: 'Choose identities, scopes, custody and the safeguards that govern access.', shortDescription: 'Scopes, keys and access windows.', featured: ['docs-identity-and-expiry', 'security', 'docs-security-profiles'], documents: ['docs-identity-and-expiry', 'security', 'docs-security-profiles', 'docs-credential-boundaries', 'docs-threat-model', 'docs-assurance', 'docs-administration-security', 'docs-managed-key-service'] },
  { id: 'run-it-reliably', title: 'Run it reliably', description: 'Install, observe, recover and manage the service through its operational lifecycle.', shortDescription: 'Installation, monitoring and recovery.', featured: ['docs-operators-installation', 'docs-operational-configuration', 'docs-management-and-discovery'], documents: ['docs-operators-installation', 'docs-operators-providers', 'docs-operators-mcp', 'docs-operators-incident-response', 'docs-operators-recovery', 'docs-management-and-discovery', 'docs-credential-lifecycle', 'docs-operational-configuration'] },
  { id: 'reference-and-evidence', title: 'Reference & evidence', description: 'Review implementation context, verification records and the release handoff.', shortDescription: 'Commands, evidence and release notes.', featured: ['docs-implementation-plan', 'docs-verification', 'release'], documents: ['docs-implementation-plan', 'docs-integration-testing', 'docs-verification', 'release', 'contributing', 'code-of-conduct', 'support'] }
];

export function groupForDocument(documentId) {
  return navigationGroups.find(group => group.documents.includes(documentId)) || null;
}

export function validateExploreNavigation(catalog) {
  if (!catalog?.documents?.length) throw new Error('Documentation manifest is empty.');
  // Consume each expected ID once so a duplicate cannot mask a missing document.
  const remaining = new Set(navigationGroups.flatMap(group => group.documents));
  if (remaining.size !== catalog.documents.length || catalog.documents.some(item => !remaining.delete(item.id))) {
    throw new Error('Documentation navigation is incomplete.');
  }
}

const withoutTrailingSlash = value => value.endsWith('/') ? value.slice(0, -1) : value;
const withoutGitSuffix = value => value.endsWith('.git') ? value.slice(0, -4) : value;
const withoutOuterSlashes = value => {
  let result = value;
  while (result.startsWith('/')) result = result.slice(1);
  while (result.endsWith('/')) result = result.slice(0, -1);
  return result;
};
function repositoryBase(catalog) {
  const repository = String(catalog.repository || '').trim();
  const normalized = withoutGitSuffix(withoutTrailingSlash(repository));
  if (normalized.startsWith('http')) return normalized;
  const path = withoutOuterSlashes(repository);
  return path ? `https://github.com/${path}` : '';
}

const snapshotId = catalog => String(catalog.sourceFreezeManifestSha256 || catalog.snapshotSha || catalog.snapshotHash || catalog.revision || 'local');
const repositoryBranch = catalog => String(catalog.repositoryBranch || catalog.branch || catalog.sourceBranch || 'feature/initial-implementation');

export function documentSourceHref(catalog, path) {
  const repository = repositoryBase(catalog);
  return repository ? `${repository}/blob/${encodeURIComponent(repositoryBranch(catalog))}/${path}` : '';
}

export function renderSnapshotProvenance(catalog, { rail, revision, link }) {
  const short = snapshotId(catalog).slice(0, 12);
  rail.textContent = `Local working-tree snapshot · ${catalog.snapshotDate} · ${short}`;
  revision.textContent = `Local working-tree snapshot ${short} · ${catalog.snapshotDate}`;
  const repository = repositoryBase(catalog);
  if (repository) {
    link.href = `${repository}/tree/${encodeURIComponent(repositoryBranch(catalog))}`;
  } else {
    const note = link.ownerDocument.createElement('span');
    revision.classList.remove('visually-hidden');
    note.append('Repository source unavailable. ', revision);
    link.parentNode.append(note);
    link.remove();
  }
}

export function exploreHomeMarkup({ compact = false } = {}) {
  const entries = `<ul class="explore-topic-menu${compact ? ' is-compact' : ''}">${navigationGroups.map(group => `<li><a href="${compact ? `/explore#doc=${encodeURIComponent(group.featured[0])}&amp;part=part-1` : `/explore#group=${encodeURIComponent(group.id)}`}"><span><strong>${group.title}</strong><span class="topic-description topic-description-long">${group.description}</span><span class="topic-description topic-description-short" aria-hidden="true">${group.shortDescription}</span></span>${arrow}</a></li>`).join('')}</ul>`;
  return compact ? entries : `<nav aria-label="Explore topics">${entries}</nav>`;
}
