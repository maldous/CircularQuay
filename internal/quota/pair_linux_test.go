//go:build linux

package quota

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

const quotaPairTestNow int64 = 1_800_000_000

type quotaPairTestFixture struct {
	trust             pairTrust
	publisher, issuer ed25519.PrivateKey
	pair              releasePair
	auth              pairAuthorization
}

func newQuotaPairTestFixture(t *testing.T) quotaPairTestFixture {
	t.Helper()
	publisher, publisherSecret := generateQuotaPairTestKey(t)
	issuer, issuerSecret := generateQuotaPairTestKey(t)
	revision := strings.Repeat("a", 40)
	evidence := strings.Repeat("b", 64)
	target := "linux/" + runtime.GOARCH + "/fixture"
	builder := "synthetic-builder"
	return quotaPairTestFixture{
		trust: pairTrust{
			publisher: publisher, issuer: issuer, revision: revision,
			target: target, builder: builder, evidence: evidence, maxAge: 60,
		},
		publisher: publisherSecret,
		issuer:    issuerSecret,
		pair: releasePair{
			Purpose: "cq-quota-pair-v1", Repository: "maldous/CircularQuay",
			Revision: revision, Builder: builder, Target: target, Protocol: helperProtocolVersion,
			CallerDigest: strings.Repeat("c", 64), CallerSize: 32,
			HelperDigest: strings.Repeat("d", 64), HelperSize: 64, Evidence: evidence,
		},
		auth: pairAuthorization{
			Purpose: "cq-quota-authorization-v1", UID: 1701, Revision: 5,
			Issued: quotaPairTestNow - 10, Expires: quotaPairTestNow + 30,
		},
	}
}

func generateQuotaPairTestKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	public, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { clear(key) })
	return public, key
}

func marshalQuotaPairTest(t *testing.T, data any) []byte {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func quotaPairTestDigest(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func quotaPairTestEnvelope(raw []byte, key ed25519.PrivateKey) signedDocument {
	return signedDocument{
		Payload:   base64.StdEncoding.EncodeToString(raw),
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(key, raw)),
	}
}

func signQuotaPairTest(t *testing.T, value any, key ed25519.PrivateKey) []byte {
	t.Helper()
	return marshalQuotaPairTest(t, quotaPairTestEnvelope(marshalQuotaPairTest(t, value), key))
}

func (f quotaPairTestFixture) authorizationFor(pair []byte) pairAuthorization {
	auth := f.auth
	auth.PairDigest = quotaPairTestDigest(pair)
	return auth
}

func assertQuotaPairRefused(t *testing.T, trust pairTrust, pair, permit []byte, epoch uint64, digest string, uid int) {
	t.Helper()
	selection, err := trust.verify(pair, permit, epoch, digest, uid, quotaPairTestNow)
	if err != ErrUnsupported || selection != (quotaSelection{}) {
		t.Fatal("invalid pair returned a selection or an unexpected error")
	}
}

func TestQuotaPairLinkedTrustRequiresDistinctValidBuildInputs(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	const (
		publisher = iota
		issuer
		revision
		target
		builder
		evidence
		freshness
	)
	valid := [7]string{
		hex.EncodeToString(f.trust.publisher), hex.EncodeToString(f.trust.issuer),
		f.trust.revision, f.trust.target, f.trust.builder, f.trust.evidence,
		strconv.FormatInt(f.trust.maxAge, 10),
	}
	parse := func(inputs [7]string) (pairTrust, error) {
		return parsePairTrust(inputs[publisher], inputs[issuer], inputs[revision], inputs[target],
			inputs[builder], inputs[evidence], inputs[freshness])
	}
	trust, err := parse(valid)
	if err != nil || !reflect.DeepEqual(trust, f.trust) {
		t.Fatal("valid build trust was refused or changed during parsing")
	}
	tests := []struct {
		name  string
		field int
		value string
	}{
		{"shared key", issuer, valid[publisher]},
		{"absent publisher", publisher, ""},
		{"all-zero issuer", issuer, strings.Repeat("0", 64)},
		{"nonhex issuer", issuer, "z" + valid[issuer][1:]},
		{"noncanonical revision", revision, strings.ToUpper(valid[revision])},
		{"wrong revision length", revision, valid[revision][:38]},
		{"wrong operating system", target, "darwin/" + runtime.GOARCH + "/fixture"},
		{"wrong architecture", target, "linux/not-this-architecture/fixture"},
		{"missing variant", target, "linux/" + runtime.GOARCH + "/"},
		{"nested variant", target, valid[target] + "/other"},
		{"variant with whitespace", target, valid[target] + " "},
		{"absent builder", builder, ""},
		{"absent evidence", evidence, ""},
		{"nonnumeric freshness", freshness, "seconds"},
		{"overflowing freshness", freshness, "9223372036854775808"},
		{"zero freshness", freshness, "0"},
		{"negative freshness", freshness, "-1"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			inputs := valid
			inputs[test.field] = test.value
			if _, err := parse(inputs); err != ErrUnsupported {
				t.Fatal("invalid build trust was accepted")
			}
		})
	}
}

func TestQuotaPairDocumentAuthenticatesExactPayloadBytes(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	canonical := marshalQuotaPairTest(t, f.pair)
	formatted := append([]byte(" \n"), canonical...)
	envelope := quotaPairTestEnvelope(formatted, f.publisher)
	var got releasePair
	if err := verifyPairDocument(marshalQuotaPairTest(t, envelope), f.trust.publisher, &got); err != nil || got != f.pair {
		t.Fatal("valid signature over the exact formatted bytes was refused")
	}
	envelope.Payload = base64.StdEncoding.EncodeToString(canonical)
	if err := verifyPairDocument(marshalQuotaPairTest(t, envelope), f.trust.publisher, &got); err != ErrUnsupported {
		t.Fatal("semantically equivalent replacement bytes were accepted under the original signature")
	}
}

func TestQuotaPairDocumentRejectsMalformedEnvelope(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	record := quotaPairTestEnvelope(marshalQuotaPairTest(t, f.pair), f.publisher)
	valid := marshalQuotaPairTest(t, record)
	maximum := append(bytes.Clone(valid), bytes.Repeat([]byte(" "), (16<<10)-len(valid))...)
	var got releasePair
	if err := verifyPairDocument(maximum, f.trust.publisher, &got); err != nil || got != f.pair {
		t.Fatal("valid envelope at the byte bound was refused")
	}
	envelope := func(payload, signature string) []byte {
		return marshalQuotaPairTest(t, signedDocument{Payload: payload, Signature: signature})
	}
	tests := []struct {
		name string
		raw  []byte
	}{
		{"absent", nil},
		{"oversized", append(maximum, ' ')},
		{"trailing document", append(bytes.Clone(valid), []byte("{}")...)},
		{"missing field", []byte(`{"payload":"AA=="}`)},
		{"noncanonical field", []byte(strings.Replace(string(valid), "payload", "Payload", 1))},
		{"null field", []byte(`{"payload":null,"signature":"AA=="}`)},
		{"duplicate field", prependQuotaPairTestField(valid, `"payload":"AA==",`)},
		{"unknown field", prependQuotaPairTestField(valid, `"extra":true,`)},
		{"empty payload", envelope("", record.Signature)},
		{"empty signature", envelope(record.Payload, "")},
		{"invalid encoding", envelope(record.Payload, "!")},
		{"unpadded signature", envelope(record.Payload, strings.TrimRight(record.Signature, "="))},
		{"signature with newline", envelope(record.Payload, record.Signature+"\n")},
		{"wrong signature length", envelope(record.Payload, "AA==")},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var decoded releasePair
			if err := verifyPairDocument(test.raw, f.trust.publisher, &decoded); err != ErrUnsupported {
				t.Fatal("malformed envelope was accepted")
			}
		})
	}
	if err := verifyPairDocument(valid, f.trust.publisher[:ed25519.PublicKeySize-1], &got); err != ErrUnsupported {
		t.Fatal("malformed verification key was accepted")
	}
}

func prependQuotaPairTestField(raw []byte, nonfinalField string) []byte {
	return append([]byte("{"+nonfinalField), raw[1:]...)
}

func TestQuotaPairDocumentRejectsMalformedSignedPayload(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	valid := marshalQuotaPairTest(t, f.pair)
	tests := []struct {
		name string
		body []byte
	}{
		{"non-document", []byte("sample")},
		{"unknown field", prependQuotaPairTestField(valid, `"extra":true,`)},
		{"duplicate field", prependQuotaPairTestField(valid, `"caller_size":32,`)},
		{"missing field", []byte(strings.Replace(string(valid), `"caller_size":32,`, "", 1))},
		{"noncanonical field", []byte(strings.Replace(string(valid), "caller_size", "Caller_Size", 1))},
		{"number encoded as text", []byte(strings.Replace(string(valid), `"caller_size":32`, `"caller_size":"32"`, 1))},
		{"explicit null", []byte(strings.Replace(string(valid), `"caller_size":32`, `"caller_size":null`, 1))},
		{"multiple documents", append(bytes.Clone(valid), []byte("{}")...)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if bytes.Equal(test.body, valid) {
				t.Fatal("test did not change the signed payload")
			}
			var decoded releasePair
			raw := marshalQuotaPairTest(t, quotaPairTestEnvelope(test.body, f.publisher))
			if err := verifyPairDocument(raw, f.trust.publisher, &decoded); err != ErrUnsupported {
				t.Fatal("authenticated but malformed payload was accepted")
			}
		})
	}
}

func TestQuotaPairSelectionSeparatesSigningRoles(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	sharedTrust := f.trust
	sharedTrust.issuer = sharedTrust.publisher
	tests := []struct {
		name               string
		trust              pairTrust
		pairKey, permitKey ed25519.PrivateKey
	}{
		{"issuer signed the release", f.trust, f.issuer, f.issuer},
		{"publisher signed the permit", f.trust, f.publisher, f.publisher},
		{"trusted key reused across roles", sharedTrust, f.publisher, f.publisher},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			pair := signQuotaPairTest(t, f.pair, test.pairKey)
			auth := f.authorizationFor(pair)
			permit := signQuotaPairTest(t, auth, test.permitKey)
			assertQuotaPairRefused(t, test.trust, pair, permit, auth.Revision, quotaPairTestDigest(permit), auth.UID)
		})
	}
}

func TestQuotaPairSelectionRejectsMismatchedReleaseFields(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	tests := []struct {
		name   string
		change func(*releasePair)
	}{
		{"purpose", func(pair *releasePair) { pair.Purpose = "other" }},
		{"repository", func(pair *releasePair) { pair.Repository = "fixture/other" }},
		{"revision", func(pair *releasePair) { pair.Revision = strings.Repeat("f", 40) }},
		{"builder", func(pair *releasePair) { pair.Builder = "other" }},
		{"target", func(pair *releasePair) { pair.Target += "-other" }},
		{"protocol", func(pair *releasePair) { pair.Protocol++ }},
		{"evidence", func(pair *releasePair) { pair.Evidence = strings.Repeat("f", 64) }},
		{"caller size", func(pair *releasePair) { pair.CallerSize = 0 }},
		{"helper size", func(pair *releasePair) { pair.HelperSize = -1 }},
		{"caller digest", func(pair *releasePair) { pair.CallerDigest = "wrong length" }},
		{"helper digest", func(pair *releasePair) { pair.HelperDigest = strings.ToUpper(pair.HelperDigest) }},
		{"same binary", func(pair *releasePair) { pair.HelperDigest = pair.CallerDigest }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			changed := f.pair
			test.change(&changed)
			pair := signQuotaPairTest(t, changed, f.publisher)
			auth := f.authorizationFor(pair)
			permit := signQuotaPairTest(t, auth, f.issuer)
			assertQuotaPairRefused(t, f.trust, pair, permit, auth.Revision, quotaPairTestDigest(permit), auth.UID)
		})
	}
}

func TestQuotaPairSelectionRejectsStaleOrMismatchedAuthorization(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	pair := signQuotaPairTest(t, f.pair, f.publisher)
	baseline := f.authorizationFor(pair)
	tests := []struct {
		name   string
		change func(*pairAuthorization)
	}{
		{"wrong purpose", func(auth *pairAuthorization) { auth.Purpose = "other" }},
		{"other user", func(auth *pairAuthorization) { auth.UID++ }},
		{"previous revision", func(auth *pairAuthorization) { auth.Revision-- }},
		{"future revision", func(auth *pairAuthorization) { auth.Revision++ }},
		{"other pair", func(auth *pairAuthorization) { auth.PairDigest = strings.Repeat("f", 64) }},
		{"missing issue time", func(auth *pairAuthorization) { auth.Issued = 0 }},
		{"future issue time", func(auth *pairAuthorization) { auth.Issued = quotaPairTestNow + 1 }},
		{"expired at current second", func(auth *pairAuthorization) { auth.Expires = quotaPairTestNow }},
		{"at configured freshness bound", func(auth *pairAuthorization) { auth.Issued = quotaPairTestNow - f.trust.maxAge }},
		{"revoked", func(auth *pairAuthorization) { auth.Revoked = true }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			changed := baseline
			test.change(&changed)
			permit := signQuotaPairTest(t, changed, f.issuer)
			assertQuotaPairRefused(t, f.trust, pair, permit, baseline.Revision, quotaPairTestDigest(permit), baseline.UID)
		})
	}
}

func TestQuotaPairSelectionRequiresExactAnchorAndPairBytes(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	pair := signQuotaPairTest(t, f.pair, f.publisher)
	baseline := f.authorizationFor(pair)
	permit := signQuotaPairTest(t, baseline, f.issuer)
	digest := quotaPairTestDigest(permit)
	assertQuotaPairRefused(t, f.trust, pair, permit, 0, digest, baseline.UID)

	// Even correctly signed synthetic records must match the selected epoch digest.
	alternate := baseline
	alternate.Expires++
	otherPermit := signQuotaPairTest(t, alternate, f.issuer)
	got, err := f.trust.verify(pair, otherPermit, alternate.Revision, quotaPairTestDigest(otherPermit), alternate.UID, quotaPairTestNow)
	if err != nil || got.authorization != alternate {
		t.Fatal("alternate authorization was not valid with its own anchor")
	}
	assertQuotaPairRefused(t, f.trust, pair, otherPermit, baseline.Revision, digest, baseline.UID)

	for _, uid := range []int{0, -1} {
		auth := baseline
		auth.UID = uid
		data := signQuotaPairTest(t, auth, f.issuer)
		assertQuotaPairRefused(t, f.trust, pair, data, auth.Revision, quotaPairTestDigest(data), uid)
	}

	reformatted := append(bytes.Clone(pair), '\n')
	var decoded releasePair
	if err := verifyPairDocument(reformatted, f.trust.publisher, &decoded); err != nil {
		t.Fatal("envelope formatting unexpectedly invalidated its payload signature")
	}
	assertQuotaPairRefused(t, f.trust, reformatted, permit, baseline.Revision, digest, baseline.UID)
}

func TestQuotaPairSelectionAcceptsBothFreshnessEdges(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	pair := signQuotaPairTest(t, f.pair, f.publisher)
	for _, issued := range []int64{quotaPairTestNow, quotaPairTestNow - f.trust.maxAge + 1} {
		auth := f.authorizationFor(pair)
		auth.Issued = issued
		auth.Expires = quotaPairTestNow + 1
		permit := signQuotaPairTest(t, auth, f.issuer)
		got, err := f.trust.verify(pair, permit, auth.Revision, quotaPairTestDigest(permit), auth.UID, quotaPairTestNow)
		if err != nil || got != (quotaSelection{pair: f.pair, authorization: auth}) {
			t.Fatalf("authorization at the valid time boundary was refused for issued=%d", issued)
		}
	}
}

func TestQuotaPairCallerMatchesOnlyRunningImage(t *testing.T) {
	file, err := os.Open("/proc/self/exe")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, file)
	if err != nil {
		t.Fatal(err)
	}
	pair := releasePair{CallerSize: size, CallerDigest: hex.EncodeToString(hash.Sum(nil))}
	if !pair.matchesCaller() {
		t.Fatal("the running test image did not match its independently measured identity")
	}
	badSize := pair
	badSize.CallerSize++
	if badSize.matchesCaller() {
		t.Fatal("the running image matched the wrong size")
	}
	badDigest := pair
	badDigest.CallerDigest = strings.Repeat("0", sha256.Size*2)
	if badDigest.matchesCaller() {
		t.Fatal("the running image matched the wrong digest")
	}
}
