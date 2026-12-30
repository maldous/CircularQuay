//go:build windows

package platform

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestPublishDPAPIProjectionPropagatesStageFailure(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "private")
	path := filepath.Join(directory, "projection.bin")
	sentinel := errors.New("synthetic stage failure")
	grantCalled := false

	err := publishDPAPIProjectionWithStage(path, []byte("SYNTHETIC_PROTECTED_BLOB"), syntheticServiceSID, func(string, string) error {
		grantCalled = true
		return nil
	}, func(actualDirectory string, protected []byte) (string, error) {
		if actualDirectory != directory || string(protected) != "SYNTHETIC_PROTECTED_BLOB" {
			t.Fatal("staging received unexpected synthetic projection")
		}
		return "", sentinel
	})
	if !errors.Is(err, sentinel) || grantCalled {
		t.Fatalf("error = %v, grant called = %t", err, grantCalled)
	}
}
