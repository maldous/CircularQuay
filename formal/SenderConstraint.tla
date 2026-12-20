-------------------------- MODULE SenderConstraint --------------------------
EXTENDS Integers, Naturals, FiniteSets, TLC

\* A deliberately small, executable abstraction of internal/dpop.  Each value
\* denotes an already-validated opaque value; cryptographic parsing is outside
\* this state model.
Authorities == {"fp-a", "fp-b"}
Keys == {"key-a", "key-b"}
Resources == {"/mcp", "/other"}
JTIs == {"jti-1", "jti-2"}
Nonces == {"nonce-1", "nonce-2", "nonce-3"}
Times == 0..3
Bindings == Authorities \X Keys \X Resources
BindingJTIs == Bindings \X JTIs
NoExpiry == -1
Expiries == -1..3

VARIABLES now, currentAuthority, nonceStore, nonceExpiry, replays,
          issuedNonces, accepted, consumed, phase,
          reqAuthority, reqKey, reqResource, reqJTI, reqNonce,
          reqTokenOK, reqProofOK, reqTokenExpiry, reqProofExpiry, checked,
          expiredAccept, duplicateAccept

vars == <<now, currentAuthority, nonceStore, nonceExpiry, replays,
          issuedNonces, accepted, consumed, phase,
          reqAuthority, reqKey, reqResource, reqJTI, reqNonce,
          reqTokenOK, reqProofOK, reqTokenExpiry, reqProofExpiry, checked,
          expiredAccept, duplicateAccept>>

Binding == <<reqAuthority, reqKey, reqResource>>
Replay == <<Binding, reqJTI>>
Live(expiry) == IF expiry = NoExpiry THEN FALSE ELSE now < expiry
RequestExpiry == IF reqTokenExpiry < reqProofExpiry THEN reqTokenExpiry ELSE reqProofExpiry
CurrentRequest == reqAuthority = currentAuthority /\ reqResource = "/mcp"
ValidRequest == CurrentRequest /\ reqTokenOK /\ reqProofOK
                /\ Live(reqTokenExpiry) /\ Live(reqProofExpiry)

Init ==
  /\ now = 0
  /\ currentAuthority = "fp-a"
  /\ nonceStore = [b \in Bindings |-> {}]
  /\ nonceExpiry = [p \in (Bindings \X Nonces) |-> NoExpiry]
  /\ replays = [p \in BindingJTIs |-> NoExpiry]
  /\ issuedNonces = {}
  /\ accepted = {}
  /\ consumed = {}
  /\ phase = "idle"
  /\ reqAuthority = "fp-a"
  /\ reqKey = "key-a"
  /\ reqResource = "/mcp"
  /\ reqJTI = "jti-1"
  /\ reqNonce = ""
  /\ reqTokenOK = FALSE
  /\ reqProofOK = FALSE
  /\ reqTokenExpiry = 0
  /\ reqProofExpiry = 0
  /\ checked = FALSE
  /\ expiredAccept = FALSE
  /\ duplicateAccept = FALSE

\* A request is a concrete tuple.  The separate Verify step intentionally
\* permits Tick before the store commit, so the commit must re-check expiry.
Start ==
  /\ phase = "idle"
  /\ phase' = "received"
  /\ reqAuthority' \in Authorities
  /\ reqKey' \in Keys
  /\ reqJTI' \in JTIs
  /\ reqResource' = "/mcp"
  /\ reqNonce' \in ({""} \cup nonceStore[<<reqAuthority', reqKey', reqResource'>>])
  /\ reqTokenOK' = TRUE
  /\ reqProofOK' = TRUE
  /\ reqTokenExpiry' = 3
  /\ reqProofExpiry' = 3
  /\ checked' = FALSE
  /\ UNCHANGED <<now, currentAuthority, nonceStore, nonceExpiry, replays,
                issuedNonces, accepted, consumed, expiredAccept, duplicateAccept>>

Verify ==
  /\ phase = "received"
  /\ ValidRequest
  /\ phase' = "verified"
  /\ checked' = TRUE
  /\ UNCHANGED <<now, currentAuthority, nonceStore, nonceExpiry, replays,
                issuedNonces, accepted, consumed, reqAuthority, reqKey,
                reqResource, reqJTI, reqNonce, reqTokenOK, reqProofOK,
                reqTokenExpiry, reqProofExpiry, expiredAccept, duplicateAccept>>

\* A verified proof without a server nonce is challenged; fresh generation is
\* represented by never issuing a nonce twice in this finite run.
Challenge ==
  /\ phase = "verified"
  /\ reqNonce = ""
  /\ \E n \in Nonces \ issuedNonces:
       /\ phase' = "idle"
       /\ nonceStore' = [nonceStore EXCEPT ![Binding] = @ \cup {n}]
       /\ nonceExpiry' = [nonceExpiry EXCEPT ![<<Binding, n>>] =
                                      RequestExpiry]
       /\ issuedNonces' = issuedNonces \cup {n}
       /\ UNCHANGED <<now, currentAuthority, replays, accepted, consumed,
                     reqAuthority, reqKey, reqResource, reqJTI, reqNonce,
                     reqTokenOK, reqProofOK, reqTokenExpiry, reqProofExpiry,
                     checked, expiredAccept, duplicateAccept>>

\* This is the linearization point of PersistentStore.Consume: it validates
\* the live, binding-specific nonce and replay fence, then commits deletion,
\* replay insertion, and replacement nonce as one state transition.
Commit ==
  /\ phase = "verified"
  /\ reqNonce \in Nonces
  /\ checked
  /\ ValidRequest
  /\ reqNonce \in nonceStore[Binding]
  /\ Live(nonceExpiry[<<Binding, reqNonce>>])
  /\ ~Live(replays[Replay])
  /\ \E next \in Nonces \ issuedNonces:
       /\ phase' = "idle"
       /\ nonceStore' = [nonceStore EXCEPT ![Binding] = (@ \ {reqNonce}) \cup {next}]
       /\ nonceExpiry' = [nonceExpiry EXCEPT
             ![<<Binding, reqNonce>>] = NoExpiry,
             ![<<Binding, next>>] = RequestExpiry]
       /\ replays' = [replays EXCEPT ![Replay] = RequestExpiry]
       /\ issuedNonces' = issuedNonces \cup {next}
       /\ accepted' = accepted \cup {Replay}
       /\ consumed' = consumed \cup {<<Binding, reqNonce>>}
       /\ expiredAccept' = (expiredAccept \/ ~Live(reqTokenExpiry) \/ ~Live(reqProofExpiry))
       /\ duplicateAccept' = (duplicateAccept \/ Replay \in accepted)
       /\ UNCHANGED <<now, currentAuthority, reqAuthority, reqKey,
                     reqResource, reqJTI, reqNonce, reqTokenOK, reqProofOK,
                     reqTokenExpiry, reqProofExpiry, checked>>

Reject ==
  /\ phase \in {"received", "verified"}
  /\ phase' = "idle"
  /\ UNCHANGED <<now, currentAuthority, nonceStore, nonceExpiry, replays,
                issuedNonces, accepted, consumed, reqAuthority, reqKey,
                reqResource, reqJTI, reqNonce, reqTokenOK, reqProofOK,
                reqTokenExpiry, reqProofExpiry, checked, expiredAccept, duplicateAccept>>

\* The trusted monotonic clock advances and expired store entries are pruned.
Tick ==
  /\ now < 3
  /\ now' = now + 1
  /\ nonceStore' = [b \in Bindings |-> {n \in nonceStore[b] : now + 1 < nonceExpiry[<<b, n>>]}]
  /\ nonceExpiry' = [p \in (Bindings \X Nonces) |->
       IF now + 1 < nonceExpiry[p] THEN nonceExpiry[p] ELSE NoExpiry]
  /\ replays' = [p \in BindingJTIs |->
       IF now + 1 < replays[p] THEN replays[p] ELSE NoExpiry]
  /\ UNCHANGED <<currentAuthority, issuedNonces, accepted, consumed, phase,
                reqAuthority, reqKey, reqResource, reqJTI, reqNonce,
                reqTokenOK, reqProofOK, reqTokenExpiry, reqProofExpiry, checked,
                expiredAccept, duplicateAccept>>

\* Identity revocation supplies a new verified authority fingerprint.  A proof
\* associated with the prior fingerprint cannot satisfy CurrentRequest.
RevokeAuthority ==
  /\ phase \in {"idle", "received"}
  /\ \E a \in Authorities \ {currentAuthority}:
       /\ currentAuthority' = a
       /\ UNCHANGED <<now, nonceStore, nonceExpiry, replays, issuedNonces,
                     accepted, consumed, phase, reqAuthority, reqKey,
                     reqResource, reqJTI, reqNonce, reqTokenOK, reqProofOK,
                     reqTokenExpiry, reqProofExpiry, checked, expiredAccept, duplicateAccept>>

\* Process restart loses only request-local state; protected store contents
\* (including unexpired replay entries) remain intact.
Restart ==
  /\ phase # "idle"
  /\ phase' = "idle"
  /\ checked' = FALSE
  /\ UNCHANGED <<now, currentAuthority, nonceStore, nonceExpiry, replays,
                issuedNonces, accepted, consumed, reqAuthority, reqKey,
                reqResource, reqJTI, reqNonce, reqTokenOK, reqProofOK,
                reqTokenExpiry, reqProofExpiry, expiredAccept, duplicateAccept>>

Next == Start \/ Verify \/ Challenge \/ Commit \/ Reject \/ Tick \/ RevokeAuthority \/ Restart

TypeOK ==
  /\ now \in Times
  /\ currentAuthority \in Authorities
  /\ nonceStore \in [Bindings -> SUBSET Nonces]
  /\ nonceExpiry \in [(Bindings \X Nonces) -> Expiries]
  /\ replays \in [BindingJTIs -> Expiries]
  /\ issuedNonces \subseteq Nonces
  /\ accepted \subseteq BindingJTIs
  /\ consumed \subseteq (Bindings \X Nonces)
  /\ phase \in {"idle", "received", "verified"}
  /\ reqAuthority \in Authorities /\ reqKey \in Keys /\ reqResource \in Resources
  /\ reqJTI \in JTIs /\ reqNonce \in ({""} \cup Nonces)
  /\ reqTokenOK \in BOOLEAN /\ reqProofOK \in BOOLEAN /\ checked \in BOOLEAN
  /\ reqTokenExpiry \in Times /\ reqProofExpiry \in Times
  /\ expiredAccept \in BOOLEAN
  /\ duplicateAccept \in BOOLEAN

\* These properties are stated over the persisted/history state, rather than
\* embedded in an authorization predicate, so mutations can falsify them.
AcceptedOnlyCurrentBinding ==
  \A r \in accepted: r[1][1] \in Authorities /\ r[1][2] \in Keys /\ r[1][3] = "/mcp"
AtMostOneAcceptPerBindingJTI == ~duplicateAccept
OldNonceCannotReappear == \A pair \in consumed: pair[2] \notin nonceStore[pair[1]]
UnexpiredReplaySurvivesRestart ==
  \A r \in accepted: Live(replays[r]) => replays[r] # NoExpiry
RevokedFingerprintCannotVerify ==
  phase = "verified" => reqAuthority = currentAuthority
NoExpiredAcceptance == ~expiredAccept

Spec == Init /\ [][Next]_vars
=============================================================================
