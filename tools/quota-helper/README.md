# Linux user quota helper

`cq-quota-helper` is a one-shot, unprivileged Linux executable for the
[execution boundary](../../docs/execution-boundary-redesign.md). It targets the
[unreleased v1.0.0 line](../../RELEASE.md#version-and-branch-policy) and uses
wire protocol version 1. The release manifest must pin the exact helper artifact
separately from the caller and protocol version. This directory provides a
development build and native tests. It neither installs a service nor changes
the existing quota provider.

## Local qualification

On Linux with a C17 compiler, Linux UAPI headers defining `SYS_quotactl_fd`,
a C library providing `close_range`, a linker supporting `--wrap`, Make and Python 3.11 or newer, run as a normal
unprivileged user in this directory.

```sh
umask 077
make test
make OUT=build/clang CC=clang test
```

Use a fresh output directory for every toolchain or flag change. The executable
is `build/cq-quota-helper`. Only the fixture binary uses a simulated kernel.
The production build has no fixture switch. Tests use temporary directories
and connected socketpairs. The kernel test makes a read-only query and accepts
an explicit unsupported or unenforced response. A real successful enforcement
test still requires a separately qualified user-quota filesystem and comparison
with independent byte and inode accounting. Project quotas cannot qualify it.

### Synthetic GCC coverage

Use a matching GCC and gcov, and a fresh absolute output path outside the
checkout. From this directory, run `make -j1 OUT=<output> CC=<gcc> coverage-notes`.
Capture the four `*-coverage.gcno` files with `gcov -b -j` in a separate
notes directory. Run `make -j1 OUT=<output> CC=<gcc> test-coverage` against
the same objects, then run gcov again in a separate measured directory.

The four production C units are compiled at `-O0` and linked into the
synthetic fixtures. GCC accumulates counters for each unit in one file.
Verify the source and tool hashes, preserve both reports, and compare the
line and branch layouts before interpreting the counts. The coverage
target refuses an output containing stale counters. Use `make test-synthetic`
for a separate optimized build with wrapped quota calls. Native enforcement
evidence is obtained separately.

## Caller contract

The direct parent creates a private Linux `AF_UNIX` `SOCK_SEQPACKET` socketpair
and retains its endpoint. Start the authenticated binary with no arguments
and an empty environment. Reserve descriptor 3 for the verified executable
handle and pass the connected endpoint as 4. The parent must set close-on-exec
on unrelated descriptors and provide safe standard streams.

At startup, after exec and dynamic loading, the helper closes descriptor 3
and all descriptors above 4 before receiving a request. This protects the
request handler. Descriptors lacking close-on-exec can still be inherited
during exec and remain visible to the loader and early initialization code.
The startup test verifies closure before intake only.

The parent must bound execution time, reap the child and verify its exit status.
The helper has a five-second alarm. It accepts one packet and exits. There is
no socket pathname, listener, background process or protocol negotiation.

The parent and helper must be the same non-root, unprivileged identity. Both
need readable Linux procfs status records. Peer credentials must identify the
direct parent that created the socketpair. A missing identity check, mismatched
real, effective, saved or filesystem IDs, root UID or GID, or any inherited,
permitted, effective or ambient capability prevents a quota query. A caller
must never share or delegate its endpoint.

Send exactly four bytes `01 01 00 00` and one directory descriptor in
`SCM_RIGHTS`. The parent owns trusted directory resolution. No path, UID, quota
command or executable is supplied by the request. Only the current user's
[quota status](https://man7.org/linux/man-pages/man2/Q_XGETQSTATV.2const.html)
and [user counters](https://man7.org/linux/man-pages/man2/Q_XGETQUOTA.2const.html)
are read on the received descriptor. The helper never alters limits.

A complete reply is one 36-byte packet without ancillary data and a zero exit
status. Bytes 0 through 3 are version, result, flags and reserved zero.
The remaining four unsigned big-endian 64-bit counters are hard bytes, used
bytes, hard inodes and used inodes. Basic blocks are 512 bytes. Overflow is
unsupported. Result 0 requires flag 1 for user accounting and enforcement.
Results 1 (unsupported), 2 (unenforced) and 3 (identity refused) require zero
flags and counters. A zero limit cannot establish a usable cap. The parent
still verifies both limits and reserves. Reject malformed replies, ancillary
data, transport errors and nonzero exits without retrying on a different path.

## Release boundaries

See the [proposed installation contract](INSTALLATION.md) for artifact binding,
operator custody, descriptor isolation, upgrades and rollback.

Before routing production calls, independently verify the compiler and Linux
headers, signed artifact provenance, SBOM, reproducibility, native filesystem
results, parent integration and every intended architecture. Authenticate the
pinned executable and its installation path, ownership and modes. Never use a
setuid, setgid or file-capability installation. Keep the reviewed previous
caller and binary paired for rollback. Incompatible versions require a new
reviewed pair. No package publication, runtime activation or installed result
is established by the local tests.
