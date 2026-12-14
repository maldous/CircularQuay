# Current qualification

CircularQuay is under development. The product has no production qualification,
certification, availability SLA, public distribution, or universal provider,
client, platform, or deployment compatibility claim.

Qualification applies to one selected source revision, artifact digest, platform,
provider, client version, and test setup. A source review, schema, fixture,
workflow definition, local build, badge, or partial test result does not qualify
another revision or capability.

## Current release gates

The following gates remain required before a release or production claim.

| Area | Required evidence |
| --- | --- |
| Source and artifact | Reviewed source, reproducible artifact, digest, provenance, and installation verification. |
| Native runtime | Applicable platform, storage, privilege, reboot/recovery, and offline behavior on operator-owned hosts. |
| Security | The assurance profile, required analyzers, independent review, and unresolved findings readback. |
| Providers and identity | Selected provider, entitlement, authorization denial, lifecycle, and recovery tests. |
| SDK, MCP, and client | Supported versions, protected disclosure behavior, cancellation, and interoperability evidence. |
| Hosted service | Authenticated enrollment, custody, isolation, metering, recovery, deployment, and operational evidence. |
| Release | All applicable gates, reviewer approvals, protected branch controls, and release procedures in [RELEASE.md](../RELEASE.md). |

## Current implementation boundaries

The complete v1 design is documented in the product, configuration, identity,
managed-service, security-profile, and administration guides. Current source and
qualification must be inspected before relying on a capability. In particular,
remote management, hosted enrollment, hosted KMS and age-key retrieval, complete
assurance-profile enforcement, SCIM and lifecycle administration, provider
mutations, managed UI/API services, and broad provider or platform support are
not established by design documentation alone.

Use [the assurance contract](assurance.md), [integration testing](integration-testing.md),
[release procedures](../RELEASE.md), and the selected executable or SDK for the
applicable check. Record a new result with its immutable source and artifact
identity, environment, inputs, command or workflow, outcome, limitations, and
sanitized evidence location.

The [retained records](archive/README.md) are available solely for their
original revision-bound scope.
