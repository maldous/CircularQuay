# Current verification

Use the selected repository revision, [assurance contract](assurance.md),
[qualification requirements](qualification.md), and [GitHub Actions](https://github.com/maldous/CircularQuay/actions)
to determine the current verification state. A green job reports only the exact
workflow, source, platform, and inputs that job used. It is not release,
deployment, security-certification, provider, or compatibility evidence.

| Evidence | Establishes | Does not establish |
| --- | --- | --- |
| Source checks | The named source boundary passed its recorded checks. | A later tree, installed artifact, runtime behavior, or release. |
| SDK and protocol tests | The named package, dependency set, and allowed or denied behavior passed. | Every language, platform, provider, registry, or coverage gate. |
| Browser checks | The named preview and its focused tests passed. | Exhaustive interactions, native storage, backend authorization, or release readiness. |
| Security analysis | The recorded analyzer phase completed with its reported outcome. | Cleared findings, complete audit scope, or an unchanged later source. |
| Artifact verification | The exact artifact's bytes and recorded installation checks match. | General publication or support status. |

Follow [integration testing](integration-testing.md) for disposable provider
validation and [SECURITY.md](../SECURITY.md) for vulnerability reporting. The
[retained records](archive/README.md) are not current-head evidence.
