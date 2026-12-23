//go:build windows

package platform

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
	"golang.org/x/sys/windows"
)

// Only the current hosted fixture machine's native DPAPI and a uniquely owned
// temporary projection are exercised. No real secret, service, or stored key
// is accessed and no portability of the resulting ciphertext is asserted.
func TestOwnedNativeDPAPIRoundTrip(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "private")
	if err := EnsurePrivateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "projection.bin")
	value := []byte("SYNTHETIC_NATIVE_DPAPI_ROUNDTRIP")
	before := bytes.Clone(value)
	if err := applyDPAPI(model.Target{Path: path}, value); err != nil {
		t.Fatal("owned native DPAPI projection failed", err)
	}
	if err := ValidateFileMetadata(path, true); err != nil {
		t.Fatal("native DPAPI projection lost private metadata", err)
	}
	ciphertext, err := os.ReadFile(path)
	if err != nil || len(ciphertext) == 0 || bytes.Contains(ciphertext, before) {
		t.Fatal("owned native DPAPI output is absent or contains the synthetic plaintext")
	}
	readback, err := ReadDPAPI(path)
	if err != nil || !bytes.Equal(readback, before) || !bytes.Equal(value, before) {
		t.Fatal("owned native DPAPI readback or caller input differs", err)
	}
	assertNoDPAPIStages(t, directory)
}

func TestOwnedNativeDPAPIRejectsMissingEmptyAndInvalidBlob(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "private")
	if err := EnsurePrivateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "projection.bin")
	readback, err := ReadDPAPI(path)
	assertOwnedNativeWindowsFault(t, err, fault.Missing, "read protected file")
	if readback != nil {
		t.Fatal("missing DPAPI projection returned bytes")
	}
	for _, entry := range []struct {
		name      string
		data      []byte
		kind      fault.Kind
		operation string
	}{
		{"empty", []byte{}, fault.Invalid, "bounded DPAPI blob required"},
		{"malformed", []byte("SYNTHETIC_NOT_A_DPAPI_BLOB"), fault.Denied, "read DPAPI projection"},
	} {
		t.Run(entry.name, func(t *testing.T) {
			if err := WriteProtected(path, entry.data); err != nil {
				t.Fatal(err)
			}
			readback, err := ReadDPAPI(path)
			assertOwnedNativeWindowsFault(t, err, entry.kind, entry.operation)
			if readback != nil {
				t.Fatal("invalid native DPAPI blob returned bytes")
			}
			got, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(got, entry.data) {
				t.Fatal("readback refusal modified its owned fixture")
			}
		})
	}
}

func TestOwnedNativeDPAPIRejectsInvalidServiceBeforeProjection(t *testing.T) {
	path := filepath.Join(t.TempDir(), "projection.bin")
	old := []byte("SYNTHETIC_EXISTING_PROJECTION")
	if err := WriteProtected(path, old); err != nil {
		t.Fatal(err)
	}
	before := fileDACLText(t, path)
	for _, sid := range []string{"not-a-sid", systemSID} {
		err := applyDPAPI(model.Target{Path: path, Resource: sid}, []byte("synthetic"))
		assertOwnedNativeWindowsFault(t, err, fault.Invalid, "explicit service SID required")
	}
	err := applyDPAPI(model.Target{Path: path}, nil)
	assertOwnedNativeWindowsFault(t, err, fault.Invalid, "bounded DPAPI projection required")
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, old) || fileDACLText(t, path) != before {
		t.Fatal("invalid DPAPI admission changed the owned existing projection")
	}
	assertNoDPAPIStages(t, filepath.Dir(path))
}

func TestOwnedDPAPINativeFailureBoundaryWithholdsOutput(t *testing.T) {
	input := []byte("synthetic")
	before := bytes.Clone(input)
	calls := 0
	output, err := protectDPAPIWith(input, func(*windows.DataBlob, *windows.DataBlob) error {
		calls++
		return errors.New("synthetic dependency refusal")
	})
	assertOwnedNativeWindowsFault(t, err, fault.Apply, "protect DPAPI projection")
	if calls != 1 || output != nil || !bytes.Equal(input, before) {
		t.Fatal("failed dependency call returned output or changed caller bytes")
	}
}

func TestOwnedDPAPIRejectsUnsafeDestinationBeforeGrant(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "private")
	if err := EnsurePrivateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	nonregular := filepath.Join(directory, "owned-directory")
	if err := EnsurePrivateDirectory(nonregular); err != nil {
		t.Fatal(err)
	}
	grant := func(string, string) error {
		t.Fatal("unsafe destination reached a grant operation")
		return nil
	}
	for _, entry := range []struct {
		path      string
		data      []byte
		kind      fault.Kind
		operation string
	}{
		{"relative", []byte("synthetic"), fault.Invalid, "protected destination"},
		{filepath.Join(directory, "oversized"), make([]byte, MaxDocumentSize+1), fault.Invalid, "protected destination"},
		{nonregular, []byte("synthetic"), fault.Trust, "nonregular destination"},
	} {
		err := publishDPAPIProjection(entry.path, entry.data, "", grant)
		assertOwnedNativeWindowsFault(t, err, entry.kind, entry.operation)
	}
	if info, err := os.Stat(nonregular); err != nil || !info.IsDir() {
		t.Fatal("unsafe destination refusal modified the owned directory")
	}
	assertNoDPAPIStages(t, directory)
}

func assertOwnedNativeWindowsFault(t *testing.T, err error, kind fault.Kind, operation string) {
	t.Helper()
	var refusal *fault.Error
	if !errors.As(err, &refusal) || refusal.Kind != kind || refusal.Operation != operation || errors.Unwrap(err) != nil {
		t.Fatalf("native refusal lost exact sanitized category or operation: %v", err)
	}
}
