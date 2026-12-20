# Sender-constraint model

`SenderConstraint.tla` is a finite TLC model of the resource server’s DPoP
nonce and replay store. It models a verified token and a signature-valid proof
as opaque booleans, then checks the state transitions that bind an accepted
request to the current authority fingerprint, DPoP key, configured resource,
nonce, JTI and both expiry fences. `Commit` is one atomic store update and
rechecks time after `Verify`; `Tick` between them is the bounded TOCTOU case.

The model assumes a trusted monotonic server clock that does not roll back, a
trustworthy OS/filesystem with a single local process lock and durable protected
writes, authenticated authority fingerprints supplied by the identity layer,
and correct crypto/JWT and random-nonce implementations. It does not prove
cryptography, filesystem or OS behavior, token issuance, resistance to a host
administrator, clustered-store correctness, or liveness. The implementation is
explicitly single replica, with replay/nonce records scoped to each authority
fingerprint/key/resource binding.

TLC explores only the configured finite values (two authority fingerprints and
keys, two JTIs, three nonces, and time `0..3`). A deliberately private mutant
which removes the replay fence from `Commit` produces a counterexample: accept
a binding/JTI, use its replacement nonce, then accept the same binding/JTI
again. The checked model retains the replay guard. Expiry is checked both at
verification and at the atomic commit, so `Tick` can expose a TOCTOU error.
