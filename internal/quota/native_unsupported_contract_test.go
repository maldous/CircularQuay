//go:build !linux

package quota

import (
	"errors"
	"testing"
)

func TestNativeUnsupportedQuotaFailsClosedWithoutChangingIdentity(t *testing.T) {
	directory := t.TempDir()
	provider := Native()
	status, err := provider.Status(directory)
	if !errors.Is(err, ErrUnsupported) || status != (Status{}) {
		t.Fatalf("unsupported platform claimed quota: %v", err)
	}
	if err := Check(provider, directory, Limits{}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unsupported platform admitted fetch: %v", err)
	}
	if err := ValidateFetchIdentity(); err != nil {
		t.Fatalf("unsupported no-op identity check changed its contract: %v", err)
	}
}
