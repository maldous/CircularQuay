# Linux quota helper installation contract

This is the proposed packaging design for the [one-shot helper](README.md).
The local Makefile builds development bytes only. There is no published
helper, installer, production selection mechanism or signed pair in this
directory. Keep [production adoption](../../docs/execution-boundary-redesign.md#rollout-and-backout)
separate from building or testing it.

## Authenticate a pair

The release owner builds a separate versioned Linux helper artifact from
reviewed source for each supported Linux target. The
[release matrix](../../.goreleaser.yaml) defines the target set, including
architecture variants. Preserve the existing native archive contract.
The helper is a required companion wherever the Linux quota path is used.
A missing target blocks that qualification. Do not substitute another ABI,
a host compiler build, a fixture, a script or an unverified download.

The independently authenticated release record must bind all of the following
for each permitted pair.

- Repository, immutable release revision, builder workflow and identity.
- Exact caller version and executable SHA-256, helper version and executable
  SHA-256, artifact names, sizes and archive digests. Protocol version 1 has
  the fixed [request and response layout](README.md#caller-contract).
  A protocol match alone never authorizes a different binary.
- Linux architecture and variant, ELF class and machine, supported kernel
  and libc combinations, dynamic loader and shared-library requirements.
  Include the actual compiler, header, linker and build input identities,
  SBOM, reproducibility result and native acceptance evidence.

Follow the [release trust route](../../RELEASE.md). Verify the signed record,
expected publisher, workflow, source and artifact subjects independently of
the download location. Verify both the archive and extracted file. Reject
unknown, duplicate, conflicting, revoked or incomplete bindings. A checksum
file from the same download alone cannot authorize execution. Keep the
verified record and verification material available for offline revalidation.

Apply the selected [security profile](../../docs/security-profiles.md).
The operator verifies the issuer, scope, revision and validity of authorization
updates before atomically replacing protected state. Preserve the highest
accepted revision across restore and rollback. Serialize each launch decision
with updates, including launches by older running callers. Check fresh
authorization immediately before execution and rollback. A revoked pair
remains ineligible even if its bytes and signature still verify. Never restore
old authorization with an old binary. Offline verification cannot reveal an
unreceived revocation. Honor the shorter of the signed validity period and
the profile's permitted freshness window. If authority, time or freshness
cannot be established, refuse the dependent launch or rollback.

## Stage without activation

For the per-user installation, select an absolute, operator-owned private root
at installation time. A conventional root is `~/.local/lib/cq/quota`. Resolve
the operator's home once from trusted installation context. Record the
absolute root outside workspaces, model input and project configuration.
Never infer it at launch from the current directory, environment or PATH.

1. Check every path component using protected directory handles. Refuse
   symlinks, unexpected mounts, untrusted owners, writable group or other
   permissions and ACLs granting additional writers. Require root or operator
   ownership of ancestors and operator ownership of the private root and all
   descendants. Use mode `0700` for the private directories.
2. Below that root, stage on the same filesystem in a fresh private directory.
   Select the one declared regular executable. Reject unexpected members,
   links, absolute names, traversal, devices and special files before extraction.
   Write a fresh file without preserving archive ownership, ACLs or extended
   attributes. Require operator ownership, one link, mode `0500`, no set-ID
   bits and no file capabilities. Verify the installed bytes and runtime
   dependencies against the authenticated record.
3. Flush the file and staging directory, then publish without replacement at
   `<helper-sha256>/cq-quota-helper` under the private root. Use the full
   lowercase digest. Flush the containing directory. Reuse an existing
   destination only after identical verification. Never repair it in place.
4. Record the exact caller digest, verified pair identity and absolute helper
   location in protected operator state. Staging alone cannot make this the
   selected pair. No unit, socket listener, administrator privilege or runtime
   network access is needed.

## Launch and retire

Before each launch, require the actual caller and target to match one approved
pair. Open the selected helper once, verify its permissions, ELF identity,
ownership and digest on the retained file and execute that same file. Require
trusted loader and library locations and the descriptor execution facility.
Reject an unavailable or untrusted dependency. Do not reopen an executable by
name, search for a replacement or continue fetch with quota checks disabled.

The parent must isolate descriptors **before execution**. Supply safe standard
streams, verified executable descriptor 3 and connected socket descriptor 4.
Nothing else may reach the loader. Use atomic close-on-exec creation throughout
the parent, account for inherited descriptors and verify the child mapping.
An after-open flag change can race another launch. Refuse launch if isolation
cannot be established. The helper's startup closure protects its request
handler only. See [open(2)](https://man7.org/linux/man-pages/man2/open.2.html)
and [execve(2)](https://man7.org/linux/man-pages/man2/execve.2.html).

The operator stages and qualifies the new pair alongside the previous one.
Bind selection to the exact caller digest before switching callers. Serialize
changes, atomically replace and flush the protected selection record, and
preserve the prior valid mapping for callers still running. An interrupted
switch must leave a verified pair or a refused launch. Drain existing calls
before retirement. Roll back only to a still-authorized, compatible and
reverified caller and helper together. If neither pair is eligible, stop the
dependent operation. Preserve other users' installations, unrelated files
and credentials. Remove only verified, unreferenced installed artifacts.

## Independent acceptance before adoption

On every intended native target, qualify clean install, existing identical
install, upgrade, interrupted staging and selection, rollback and uninstall.
Exercise expiry, revocation during upgrade and recovery of an older backup.
Check wrong caller, digest, architecture, protocol and loader, changed path or
mode, unsupported filesystem, denied access and missing descriptor support.
Measure the descriptor set at the exec boundary, including concurrent launches
and an inherited unrelated descriptor. A post-startup observation cannot
establish this property. Exercise real byte and inode enforcement, identity,
cancellation, child reaping and descriptor cleanup through the installed
pair. Retain the exact digests, OS and tool identities and results alongside
the [whole-product qualification record](../../docs/qualification.md).
Cross-builds and synthetic fixtures alone cannot qualify a target.
