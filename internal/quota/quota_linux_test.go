//go:build linux

package quota

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestValidateIdentityRejectsUnrepresentableUID(t *testing.T) {
	if err := validateIdentity(-1, -1, nil); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("negative UID error = %v", err)
	}
	if strconv.IntSize <= 32 {
		return
	}
	maximum := uint64(^uint32(0))
	overflow := int(maximum + 1)
	if err := validateIdentity(overflow, overflow, nil); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("overflow UID error = %v", err)
	}
	clean := []byte("CapInh:\t0\nCapPrm:\t0\nCapEff:\t0\nCapAmb:\t0\n")
	if err := validateIdentity(int(maximum), int(maximum), clean); err != nil {
		t.Fatalf("maximum UID rejected: %v", err)
	}
}

func TestNativeProviderRetainsDirectoryAndCounters(t *testing.T) {
	path := t.TempDir()
	expectedDirectory, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	want := Status{HardBytes: ^uint64(0), UsedBytes: 1024, HardInodes: 7, UsedInodes: 3, UserEnforced: true}
	var retained *os.File
	provider := NativeContext(ctx).(nativeProvider)
	got, err := provider.statusWithPairedReader(path, func() error { return nil }, func(gotCtx context.Context, directory *os.File) (Status, error) {
		if gotCtx != ctx {
			t.Fatal("quota reader did not receive the caller's context")
		}
		info, err := directory.Stat()
		if err != nil || !os.SameFile(expectedDirectory, info) {
			t.Fatalf("quota reader did not receive the protected directory: %v", err)
		}
		retained = directory
		return want, nil
	})
	if err != nil || got != want {
		t.Fatalf("quota status = %#v, %v; want %#v", got, err, want)
	}
	if _, err := retained.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("quota directory was retained after the read: %v", err)
	}
}

func TestNativeProviderRejectsUnprovenStatus(t *testing.T) {
	for _, test := range []struct {
		name   string
		status Status
		err    error
		want   error
	}{
		{"unsupported", Status{}, ErrUnsupported, ErrUnsupported},
		{"accounting only", Status{UsedBytes: 1024}, ErrUnenforced, ErrUnenforced},
		{"privileged", Status{}, ErrPrivileged, ErrPrivileged},
		{"invalid result", Status{UserEnforced: true, HardBytes: 1024}, errInvalidHelperFrame, ErrUnsupported},
		{"enforcement absent", Status{HardBytes: 1024}, nil, ErrUnenforced},
	} {
		t.Run(test.name, func(t *testing.T) {
			provider := Native().(nativeProvider)
			status, err := provider.statusWithPairedReader(t.TempDir(), func() error { return nil }, func(context.Context, *os.File) (Status, error) {
				return test.status, test.err
			})
			if status != (Status{}) || err != test.want {
				t.Fatalf("quota status = %#v, %v; want no counters and %v", status, err, test.want)
			}
		})
	}
}

func TestValidateIdentityRejectsRootAndQuotaBypassCapability(t *testing.T) {
	clean := []byte("CapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\n")
	if err := validateIdentity(1000, 1000, clean); err != nil {
		t.Fatalf("unprivileged identity rejected: %v", err)
	}
	if err := validateIdentity(1000, 1001, clean); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("mismatched identity accepted: %v", err)
	}
	if err := validateIdentity(0, 1000, clean); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("real root accepted: %v", err)
	}
	if err := validateIdentity(1000, 0, clean); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("effective root accepted: %v", err)
	}
	for _, field := range []string{"CapInh", "CapPrm", "CapEff", "CapAmb"} {
		status := strings.Replace(string(clean), field+":\t0000000000000000", field+":\t0000000001000000", 1)
		if err := validateIdentity(1000, 1000, []byte(status)); !errors.Is(err, ErrPrivileged) {
			t.Fatalf("%s CAP_SYS_RESOURCE accepted: %v", field, err)
		}
	}
	admin := strings.Replace(string(clean), "CapEff:\t0000000000000000", "CapEff:\t0000000000200000", 1)
	if err := validateIdentity(1000, 1000, []byte(admin)); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("CAP_SYS_ADMIN accepted: %v", err)
	}
	if err := validateIdentity(1000, 1000, []byte("CapEff:\t0\n")); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("incomplete capability status accepted: %v", err)
	}
}

func TestCapabilitySetParsingAndFilePrivilegeGuards(t *testing.T) {
	if _, ok := capabilitySets([]byte("CapInh:\tnot-hex\nCapPrm:\t0\nCapEff:\t0\nCapAmb:\t0\n")); ok {
		t.Fatal("malformed capability set accepted")
	}
	if capabilitySetName("CapBnd") || !capabilitySetName("CapEff") {
		t.Fatal("capability field selection changed")
	}
}

func TestCapabilitySetParsingRequiresDistinctFields(t *testing.T) {
	const complete = "CapEff:\t0\nCapBnd:\t0\nCapAmb:\t0\nCapInh:\t0\nCapPrm:\t0\n"
	if err := validateIdentity(1000, 1000, []byte(complete)); err != nil {
		t.Fatalf("complete capability record rejected: %v", err)
	}
	duplicate := strings.Replace(complete, "CapAmb:", "CapEff:", 1)
	if err := validateIdentity(1000, 1000, []byte(duplicate)); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("duplicate capability record must be rejected, got %v", err)
	}
}

func TestNativeIdentityAndExecutablePrivilegeGuards(t *testing.T) {
	identity := testNativeIdentity(t)
	path := filepath.Join(t.TempDir(), "helper")
	if err := os.WriteFile(path, []byte("synthetic"), 0700); err != nil {
		t.Fatal(err)
	}
	err := ValidateUnprivilegedExecution(path)
	if identity == nil && err != nil {
		t.Fatalf("ordinary helper rejected: %v", err)
	}
	if identity != nil && !errors.Is(err, ErrPrivileged) {
		t.Fatalf("privileged identity was not rejected: %v", err)
	}
	testFilePrivilegeGuards(t)
	if err := ValidateUnprivilegedExecution(path + "-missing"); !errors.Is(err, ErrPrivileged) {
		t.Fatalf("missing helper accepted: %v", err)
	}
}

func testNativeIdentity(t *testing.T) error {
	t.Helper()
	identity := ValidateFetchIdentity()
	if identity != nil && !errors.Is(identity, ErrPrivileged) {
		t.Fatalf("identity result = %v", identity)
	}
	return identity
}

func testFilePrivilegeGuards(t *testing.T) {
	t.Helper()
	for _, test := range []struct {
		name       string
		mode       os.FileMode
		capability []byte
		err        error
	}{
		{"setuid", os.ModeSetuid | 0700, nil, nil},
		{"setgid", os.ModeSetgid | 0700, nil, nil},
		{"capability", 0700, []byte{1}, nil},
		{"xattr failure", 0700, nil, errors.New("synthetic")},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := validateFilePrivilege(test.mode, test.capability, test.err); !errors.Is(err, ErrPrivileged) {
				t.Fatalf("privileged helper accepted: %v", err)
			}
		})
	}
}
