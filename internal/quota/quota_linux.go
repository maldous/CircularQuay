//go:build linux

package quota

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/maldous/CircularQuay/internal/platform"
	"golang.org/x/sys/unix"
)

const (
	capSysAdmin    = 21
	capSysResource = 24
)

// Native obtains enforcement and counters for the current UID through the
// authenticated, read-only quota helper.
func Native() Provider { return NativeContext(context.Background()) }

// NativeContext binds the native quota check to the caller's context.
func NativeContext(ctx context.Context) Provider { return nativeProvider{ctx: ctx} }

// ValidateFetchIdentity rejects identities that can bypass hard quota limits.
// It reads only the calling process's non-secret capability metadata.
func ValidateFetchIdentity() error {
	return validateIdentity(os.Getuid(), os.Geteuid(), readCapabilityStatus())
}

// ValidateUnprivilegedExecution also rejects a helper carrying any file
// capability or set-ID bit. Such a helper could gain CAP_SYS_RESOURCE at exec.
func ValidateUnprivilegedExecution(path string) error {
	return validateUnprivilegedExecution(path, ValidateFetchIdentity, fileCapability)
}

func validateUnprivilegedExecution(path string, identity func() error, capabilities func(string) ([]byte, error)) error {
	if err := identity(); err != nil {
		return err
	}
	info, err := os.Stat(path)
	if err != nil {
		return ErrPrivileged
	}
	capability, err := capabilities(path)
	return validateFilePrivilege(info.Mode(), capability, err)
}

func validateFilePrivilege(mode os.FileMode, capability []byte, err error) error {
	if err != nil || mode&(os.ModeSetuid|os.ModeSetgid) != 0 || len(capability) != 0 {
		return ErrPrivileged
	}
	return nil
}

func readCapabilityStatus() []byte {
	return readCapabilityStatusWith(os.ReadFile)
}

func readCapabilityStatusWith(read func(string) ([]byte, error)) []byte {
	data, err := read("/proc/self/status")
	if err != nil {
		return nil
	}
	return data
}

func validateIdentity(realUID, effectiveUID int, status []byte) error {
	if realUID == 0 || effectiveUID == 0 || realUID != effectiveUID {
		return ErrPrivileged
	}
	if realUID < 0 || uint64(realUID) > uint64(^uint32(0)) {
		return ErrUnsupported
	}
	sets, ok := capabilitySets(status)
	if !ok || sets&dangerousCapabilityMask() != 0 {
		return ErrPrivileged
	}
	return nil
}

func dangerousCapabilityMask() uint64 {
	return uint64(1)<<capSysResource | uint64(1)<<capSysAdmin
}

func capabilitySets(status []byte) (uint64, bool) {
	var sets uint64
	seen := make(map[string]struct{}, 4)
	for _, line := range strings.Split(string(status), "\n") {
		name, value, ok := strings.Cut(line, ":\t")
		if !ok || !capabilitySetName(name) {
			continue
		}
		if _, duplicate := seen[name]; duplicate {
			return 0, false
		}
		parsed, err := strconv.ParseUint(strings.TrimSpace(value), 16, 64)
		if err != nil {
			return 0, false
		}
		sets |= parsed
		seen[name] = struct{}{}
	}
	return sets, len(seen) == 4
}

func capabilitySetName(name string) bool {
	return name == "CapInh" || name == "CapPrm" || name == "CapEff" || name == "CapAmb"
}

func fileCapability(path string) ([]byte, error) {
	return fileCapabilityWith(path, unix.Getxattr)
}

func fileCapabilityWith(path string, get func(string, string, []byte) (int, error)) ([]byte, error) {
	data := make([]byte, 64)
	size, err := get(path, "security.capability", data)
	if errors.Is(err, unix.ENODATA) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return data[:size], nil
}

type nativeProvider struct{ ctx context.Context }

func (provider nativeProvider) Status(path string) (Status, error) {
	return provider.statusWithPairedReader(path, ValidateFetchIdentity, readPairedQuota)
}

func (provider nativeProvider) statusWithPairedReader(path string, validateIdentity func() error, read func(context.Context, *os.File) (Status, error)) (Status, error) {
	return provider.statusWithDirectory(path, validateIdentity, openQuotaDirectory, read)
}

func (provider nativeProvider) statusWithDirectory(path string, validateIdentity func() error, open func(string) (*os.File, error), read func(context.Context, *os.File) (Status, error)) (Status, error) {
	ctx := provider.ctx
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	if err := validateIdentity(); err != nil {
		return Status{}, err
	}
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	directory, err := open(path)
	if err != nil {
		return pairedQuotaResult(ctx, Status{}, err)
	}
	defer directory.Close()
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	status, err := read(ctx, directory)
	return pairedQuotaResult(ctx, status, err)
}

func openQuotaDirectory(path string) (*os.File, error) {
	return openQuotaDirectoryWithOperation(path, unix.Openat2)
}

func openQuotaDirectoryWithOperation(path string, open func(int, string, *unix.OpenHow) (int, error)) (*os.File, error) {
	if !filepath.IsAbs(path) {
		return nil, ErrUnsupported
	}
	before, err := os.Lstat(path)
	if err != nil || platform.ValidatePrivateDirectory(path) != nil {
		return nil, ErrUnsupported
	}
	// Reject symlinks in every component during the actual open, including
	// any alias introduced since the private-directory check.
	fd, err := open(unix.AT_FDCWD, path, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return nil, ErrUnsupported
	}
	directory := os.NewFile(uintptr(fd), path)
	opened, err := directory.Stat()
	if err != nil || !os.SameFile(before, opened) || before.Mode() != opened.Mode() {
		_ = directory.Close()
		return nil, ErrUnsupported
	}
	return directory, nil
}

func pairedQuotaResult(ctx context.Context, status Status, err error) (Status, error) {
	if canceled := ctx.Err(); canceled != nil {
		return Status{}, canceled
	}
	switch {
	case errors.Is(err, ErrUnenforced):
		return Status{}, ErrUnenforced
	case errors.Is(err, ErrPrivileged):
		return Status{}, ErrPrivileged
	case err != nil:
		return Status{}, ErrUnsupported
	case !status.UserEnforced:
		return Status{}, ErrUnenforced
	default:
		return status, nil
	}
}
