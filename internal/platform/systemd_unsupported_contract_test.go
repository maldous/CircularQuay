//go:build !linux || android

package platform

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestNativeSystemdUnsupportedPlatformRefusesSyntheticCredential(t *testing.T) {
	data := []byte("synthetic data")
	before := bytes.Clone(data)
	err := applySystemd(context.Background(), model.Target{Path: filepath.Join(t.TempDir(), "synthetic")}, data)
	var refusal *fault.Error
	if !errors.As(err, &refusal) || refusal.Kind != fault.Unsupported || refusal.Operation != "systemd credentials on this platform" {
		t.Fatalf("unsupported systemd capability did not refuse: %v", err)
	}
	if !bytes.Equal(data, before) {
		t.Fatal("unsupported systemd capability changed caller-owned bytes")
	}
}
