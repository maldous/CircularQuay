//go:build linux

package quota

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"unsafe"
)

// Linux QCMD values for Q_XGETQSTATV and Q_XGETQUOTA with USRQUOTA (0).
const (
	abiUserStatusCommand = 0x580800
	abiUserQuotaCommand  = 0x580300
)

func TestLinuxQuotaABISizesAndBlockConversion(t *testing.T) {
	if got := unsafe.Sizeof(quotaStatV{}); got != 160 {
		t.Fatalf("fs_quota_statv size = %d, want 160", got)
	}
	if got := unsafe.Sizeof(diskQuota{}); got != 112 {
		t.Fatalf("fs_disk_quota size = %d, want 112", got)
	}
	if blocksToBytes(2) != 1024 || blocksToBytes(^uint64(0)) != ^uint64(0) {
		t.Fatal("quota block conversion is not saturating 512-byte conversion")
	}
}

func TestStatusForDirectoryRequiresFlagsAndReadsCurrentEffectiveUIDQuota(t *testing.T) {
	const directory, uid = 9, 1000
	control := func(fd, command, id int, address unsafe.Pointer) error {
		if fd != directory {
			t.Fatalf("quota query descriptor = %d, want %d", fd, directory)
		}
		switch command {
		case abiUserStatusCommand:
			stat := (*quotaStatV)(address)
			if id != 0 || stat.Version != 1 {
				t.Fatalf("status query ID = %d, version = %d; want 0 and 1", id, stat.Version)
			}
			*stat = quotaStatV{Version: 1, Flags: 0x3}
		case abiUserQuotaCommand:
			if id != uid {
				t.Fatalf("quota query ID = %d, want effective UID %d", id, uid)
			}
			*(*diskQuota)(address) = diskQuota{
				Version: 1, Flags: 0x1, ID: uid,
				BlockHardLimit: 4, BlockCount: 2, InodeHardLimit: 7, InodeCount: 3,
			}
		default:
			t.Fatalf("unexpected quota command: %x", command)
		}
		return nil
	}
	status, err := statusForDirectoryWithIdentity(directory, uid, uid, control)
	if err != nil {
		t.Fatal(err)
	}
	want := Status{HardBytes: 2048, UsedBytes: 1024, HardInodes: 7, UsedInodes: 3, UserEnforced: true}
	if status != want {
		t.Fatalf("unexpected quota status: %#v", status)
	}
}

func TestStatusForDirectoryRejectsInvalidReturnedABI(t *testing.T) {
	const uid = 1000
	cases := []struct {
		name        string
		statVersion int8
		disk        diskQuota
		wantCalls   int
	}{
		{"status version", 2, diskQuota{Version: 1, Flags: 1, ID: uid}, 1},
		{"quota version", 1, diskQuota{Version: 2, Flags: 1, ID: uid}, 2},
		{"quota type", 1, diskQuota{Version: 1, Flags: 2, ID: uid}, 2},
		{"quota ID", 1, diskQuota{Version: 1, Flags: 1, ID: uid + 1}, 2},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			status, err := statusForDirectoryWithIdentity(9, uid, uid, func(_ int, command, _ int, address unsafe.Pointer) error {
				calls++
				switch command {
				case abiUserStatusCommand:
					*(*quotaStatV)(address) = quotaStatV{Version: test.statVersion, Flags: 0x3}
				case abiUserQuotaCommand:
					*(*diskQuota)(address) = test.disk
				default:
					t.Fatalf("unexpected quota command: %x", command)
				}
				return nil
			})
			if status != (Status{}) || !errors.Is(err, ErrUnsupported) || calls != test.wantCalls {
				t.Fatalf("status = %#v, error = %v, calls = %d; want empty status, ErrUnsupported, %d calls", status, err, calls, test.wantCalls)
			}
		})
	}
}

func TestQuotaUserIDRejectsUnrepresentableIdentities(t *testing.T) {
	if _, err := quotaUserID(-1); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("negative UID error = %v", err)
	}
	if strconv.IntSize > 32 {
		overflow := int(uint64(^uint32(0)) + 1)
		if _, err := quotaUserID(overflow); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("overflow UID error = %v", err)
		}
	}
	if strconv.IntSize > 32 {
		maximum := int(uint64(^uint32(0)))
		if got, err := quotaUserID(maximum); err != nil || got != ^uint32(0) {
			t.Fatalf("maximum UID = %d, %v", got, err)
		}
	}
}

func TestStatusForDirectoryRejectsUnrepresentableIdentityBeforeQuery(t *testing.T) {
	called := false
	_, err := statusForDirectoryWithIdentity(9, -1, -1, func(int, int, int, unsafe.Pointer) error {
		called = true
		return nil
	})
	if !errors.Is(err, ErrUnsupported) || called {
		t.Fatalf("invalid identity result = %v, called = %t", err, called)
	}
}

func TestStatusForDirectoryRejectsMismatchedIdentityBeforeQuery(t *testing.T) {
	called := false
	_, err := statusForDirectoryWithIdentity(9, 1000, 1001, func(int, int, int, unsafe.Pointer) error {
		called = true
		return nil
	})
	if !errors.Is(err, ErrPrivileged) || called {
		t.Fatalf("mismatched identity result = %v, called = %t", err, called)
	}
}

func TestStatusForDirectoryFailsClosed(t *testing.T) {
	cases := []struct {
		name    string
		control quotaControlFunc
		want    error
	}{
		{"status error", func(int, int, int, unsafe.Pointer) error { return errors.New("synthetic") }, ErrUnsupported},
		{"accounting only", func(_ int, command, _ int, address unsafe.Pointer) error {
			if command == qXGetQStatV {
				(*quotaStatV)(address).Flags = fsQuotaUserAccount
			}
			return nil
		}, ErrUnenforced},
		{"quota error", func(_ int, command, _ int, address unsafe.Pointer) error {
			if command == qXGetQStatV {
				(*quotaStatV)(address).Flags = fsQuotaUserAccount | fsQuotaUserEnforced
				return nil
			}
			return errors.New("synthetic")
		}, ErrUnsupported},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			_, err := statusForDirectoryWithControl(9, test.control)
			if !errors.Is(err, test.want) {
				t.Fatalf("error = %v, want %v", err, test.want)
			}
		})
	}
}

func TestQuotaControlRejectsInvalidDescriptor(t *testing.T) {
	if err := quotaControl(-1, qXGetQStatV, 0, unsafe.Pointer(&quotaStatV{})); err == nil {
		t.Fatal("invalid descriptor accepted")
	}
}

func TestNativeProviderOnlyReturnsSafeQuotaFailures(t *testing.T) {
	_, err := Native().Status(t.TempDir())
	if err != nil && !errors.Is(err, ErrUnsupported) && !errors.Is(err, ErrUnenforced) {
		t.Fatalf("native probe returned an unexpected error: %v", err)
	}
	if _, err = Native().Status("/path/that/does/not/exist"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unopened directory error = %v", err)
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
