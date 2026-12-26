package keyservice

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/maldous/CircularQuay/internal/fault"
)

func TestCompleteEnrollmentCancellationAfterAuthorizationDoesNotEnable(t *testing.T) {
	store := &memoryStore{}
	service := &Service{authorizer: coverageAuthorizer{}, store: store}
	ctx := &coverageCancellationContext{cancelAfter: 3}

	result, err := service.completeEnrollment(ctx, fixtureRequest(), EnrollmentResult{Disposition: EnrollmentEnabled, Enrollment: fixtureEnrollment()})
	if result != (EnrollmentResult{Disposition: EnrollmentReconcile}) {
		t.Fatalf("result = %#v, want reconcile only", result)
	}
	if !fault.Is(err, fault.Denied) || err.Error() != "access_denied: keyservice_cancelled" {
		t.Fatalf("error = %v, want cancelled denial", err)
	}
	if store.enabled != 0 || ctx.checks != 3 {
		t.Fatalf("enable calls = %d, context checks = %d", store.enabled, ctx.checks)
	}
}

func TestUnwrapParseFailureReturnsSanitizedErrorWithoutDecrypting(t *testing.T) {
	association, binding := softwareFixture()
	resolver := &softwareResolver{key: softwareTestKEK()}
	adapter := softwareAdapter(t, resolver)
	sentinel := errors.New("synthetic parse failure")
	decryptCalled := false

	result, err := adapter.unwrapWithDecryptAndParse(context.Background(), UnwrapRequest{
		Association: association,
		Context:     binding,
		Ciphertext:  coverageSoftwareEnvelope(t, association, binding),
	}, func(*jose.JSONWebEncryption, any) ([]byte, error) {
		decryptCalled = true
		return nil, nil
	}, func([]byte) (*jose.JSONWebEncryption, error) {
		return nil, sentinel
	})
	if result.Plaintext != nil || result.Receipt != (KMSReceipt{}) || !fault.Is(err, fault.Trust) || err.Error() != "trust_failure: software_jwe" {
		t.Fatalf("result = %#v, error = %v", result, err)
	}
	if decryptCalled || len(resolver.issued) != 1 || !resolver.allCleared() {
		t.Fatalf("decrypt called = %t, resolver ownership = %d/%t", decryptCalled, len(resolver.issued), resolver.allCleared())
	}
}

type coverageAuthorizer struct{}

func (coverageAuthorizer) Authorize(context.Context, ProfileBinding, Artifact, Operation, Enrollment) error {
	return nil
}

type coverageCancellationContext struct {
	checks      int
	cancelAfter int
}

func (*coverageCancellationContext) Deadline() (time.Time, bool) { return time.Time{}, false }
func (*coverageCancellationContext) Done() <-chan struct{}       { return nil }
func (*coverageCancellationContext) Value(any) any               { return nil }

func (c *coverageCancellationContext) Err() error {
	c.checks++
	if c.checks >= c.cancelAfter {
		return context.Canceled
	}
	return nil
}

func coverageSoftwareEnvelope(t *testing.T, association KMSAssociation, binding AssociationContext) []byte {
	t.Helper()
	header, err := json.Marshal(map[string]string{
		"alg":            "A256KW",
		"enc":            "A256GCM",
		"kid":            association.KeyID,
		softwareHeaderKV: association.KeyVersion,
		softwareHeaderCA: association.ConfigurationAttestation,
	})
	if err != nil {
		t.Fatal(err)
	}
	encoded := func(size int) string { return base64.RawURLEncoding.EncodeToString(make([]byte, size)) }
	envelope, err := json.Marshal(map[string]string{
		"protected":     base64.RawURLEncoding.EncodeToString(header),
		"encrypted_key": encoded(40),
		"iv":            encoded(12),
		"ciphertext":    encoded(softwareKeyBytes),
		"tag":           encoded(16),
		"aad":           base64.RawURLEncoding.EncodeToString(softwareAAD(binding)),
	})
	if err != nil {
		t.Fatal(err)
	}
	return envelope
}
