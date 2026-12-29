//go:build linux

package quota

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestNativeBoundaryContractIdentityPrecedesFileCapability(t *testing.T) {
	sentinel := errors.New("synthetic identity refusal")
	err := validateUnprivilegedExecution("unused", func() error { return sentinel }, func(string) ([]byte, error) {
		t.Fatal("identity refusal reached capability lookup")
		return nil, nil
	})
	if !errors.Is(err, sentinel) {
		t.Fatal("identity error was not retained")
	}
	err = validateUnprivilegedExecution(filepath.Join(t.TempDir(), "missing"), func() error { return nil }, func(string) ([]byte, error) {
		t.Fatal("missing file reached capability lookup")
		return nil, nil
	})
	if !errors.Is(err, ErrPrivileged) {
		t.Fatal("missing helper was admitted")
	}
}

func TestNativeBoundaryContractCapabilityReadIsFixedAndFailClosed(t *testing.T) {
	sentinel := errors.New("synthetic proc refusal")
	if got := readCapabilityStatusWith(func(path string) ([]byte, error) {
		if path != "/proc/self/status" {
			t.Fatal("capability metadata path expanded")
		}
		return []byte("not admitted"), sentinel
	}); got != nil {
		t.Fatal("failed capability read retained partial metadata")
	}
	want := []byte("synthetic bounded metadata")
	got := readCapabilityStatusWith(func(string) ([]byte, error) { return want, nil })
	if !bytes.Equal(got, want) {
		t.Fatal("successful capability metadata was lost")
	}
}

func TestNativeBoundaryContractXattrErrorAbsenceAndValueRemainDistinct(t *testing.T) {
	for _, result := range []string{"absent", "error", "value"} {
		t.Run(result, func(t *testing.T) { nativeBoundaryXattr(t, result) })
	}
}

func nativeBoundaryXattr(t *testing.T, result string) {
	t.Helper()
	sentinel := errors.New("synthetic xattr refusal")
	got, err := fileCapabilityWith("owned-fixture", nativeBoundaryXattrReader(t, result, sentinel))
	if result == "value" {
		if err != nil || !bytes.Equal(got, []byte{1, 2, 3}) {
			t.Fatal("successful capability bytes were not bounded to returned size")
		}
		return
	}
	if got != nil || (result == "error" && !errors.Is(err, sentinel)) || (result == "absent" && err != nil) {
		t.Fatal("capability absence and error were conflated")
	}
}

func nativeBoundaryXattrReader(t *testing.T, result string, sentinel error) func(string, string, []byte) (int, error) {
	t.Helper()
	return func(path, name string, destination []byte) (int, error) {
		if path != "owned-fixture" || name != "security.capability" || len(destination) != 64 {
			t.Fatal("capability lookup changed its fixed attribute or bound")
		}
		switch result {
		case "absent":
			return 0, unix.ENODATA
		case "error":
			return 0, sentinel
		default:
			copy(destination, []byte{1, 2, 3})
			return 3, nil
		}
	}
}

func TestNativeProviderDoesNotReadAfterIdentityRefusal(t *testing.T) {
	provider := Native().(nativeProvider)
	path := filepath.Join(t.TempDir(), "missing")
	status, err := provider.statusWithPairedReader(path, func() error { return ErrPrivileged }, failQuotaRead(t))
	if status != (Status{}) || err != ErrPrivileged {
		t.Fatalf("quota status = %#v, %v; want identity refusal before directory admission", status, err)
	}
}

func TestNativeProviderRefusesUnsafeDirectories(t *testing.T) {
	dir := t.TempDir()
	subdir := filepath.Join(dir, "child")
	if err := os.Mkdir(subdir, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	nonprivate := t.TempDir()
	if err := os.Chmod(nonprivate, 0750); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ name, path string }{
		{"relative", "relative"},
		{"missing", filepath.Join(dir, "missing")},
		{"file", file},
		{"nonprivate", nonprivate},
		{"symbolic path", link},
		{"symbolic ancestor", filepath.Join(link, "child")},
	} {
		t.Run(test.name, func(t *testing.T) {
			provider := Native().(nativeProvider)
			status, err := provider.statusWithPairedReader(test.path, func() error { return nil }, failQuotaRead(t))
			if status != (Status{}) || err != ErrUnsupported {
				t.Fatalf("quota status = %#v, %v; want directory refusal", status, err)
			}
		})
	}
}

func failQuotaRead(t *testing.T) func(context.Context, *os.File) (Status, error) {
	t.Helper()
	return func(context.Context, *os.File) (Status, error) {
		t.Fatal("denied quota request reached the reader")
		return Status{}, nil
	}
}

func TestNativeProviderPreservesCancellation(t *testing.T) {
	t.Run("before identity", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		provider := NativeContext(ctx).(nativeProvider)
		status, err := provider.statusWithPairedReader(t.TempDir(), func() error {
			t.Fatal("canceled quota check admitted the identity")
			return nil
		}, failQuotaRead(t))
		assertCanceledQuotaStatus(t, status, err)
	})
	t.Run("after identity", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		provider := NativeContext(ctx).(nativeProvider)
		status, err := provider.statusWithPairedReader(filepath.Join(t.TempDir(), "missing"), func() error {
			cancel()
			return nil
		}, failQuotaRead(t))
		assertCanceledQuotaStatus(t, status, err)
	})
	t.Run("after read", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		provider := NativeContext(ctx).(nativeProvider)
		status, err := provider.statusWithPairedReader(t.TempDir(), func() error { return nil }, func(context.Context, *os.File) (Status, error) {
			cancel()
			return Status{UserEnforced: true, HardBytes: 1024}, nil
		})
		assertCanceledQuotaStatus(t, status, err)
	})
}

func assertCanceledQuotaStatus(t *testing.T, status Status, err error) {
	t.Helper()
	if status != (Status{}) || err != context.Canceled {
		t.Fatalf("canceled quota status = %#v, %v; want no counters and cancellation", status, err)
	}
}

func TestNativeBoundaryContractOwnedHelperPositiveControl(t *testing.T) {
	path := filepath.Join(t.TempDir(), "inert-helper")
	if err := os.WriteFile(path, []byte("not executed"), 0600); err != nil {
		t.Fatal(err)
	}
	err := validateUnprivilegedExecution(path, func() error { return nil }, func(got string) ([]byte, error) {
		if got != path {
			t.Fatal("helper identity changed")
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal("in-process identity/capability control refused an owned regular file")
	}
}
