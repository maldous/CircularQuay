//go:build linux

package platform

import (
	"bytes"
	"context"
	"errors"
	"math"
	"os"
	"os/exec"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/unix"
)

// NativeSocketAdmission records successful close-on-exec setup for this process.
// Its zero value refuses helper launch.
type NativeSocketAdmission struct {
	marked bool
}

type nativeSocketHelperOperations struct {
	start func(*exec.Cmd) error
	kill  func(*os.Process) error
	wait  func(*exec.Cmd) error
}

// AdmitNativeSocketHelpers marks inherited descriptors above stderr without
// closing them in the caller. Use it at controlled CLI startup before any
// child launch. All later descriptor creation and receipt must preserve
// close-on-exec for the admission to remain valid.
func AdmitNativeSocketHelpers() (NativeSocketAdmission, error) {
	return admitNativeSocketHelpers(unix.CloseRange)
}

func admitNativeSocketHelpers(mark func(uint, uint, uint) error) (NativeSocketAdmission, error) {
	if err := mark(3, math.MaxUint32, unix.CLOSE_RANGE_CLOEXEC); err != nil {
		return NativeSocketAdmission{}, fault.New(fault.Unsupported, "native socket helper descriptor isolation")
	}
	return NativeSocketAdmission{marked: true}, nil
}

// StartNativeSocketHelper launches the retained executable without arguments
// or inherited environment. The verified executable and the private socket
// occupy child descriptors 3 and 4. The caller owns socket lifetime, context
// cancellation and exactly one call to the returned wait function. The PID
// identifies the child until it is reaped.
func (executable *VerifiedExecutable) StartNativeSocketHelper(ctx context.Context, admission NativeSocketAdmission, socket *os.File) (int32, func() error, error) {
	return executable.startNativeSocketHelper(ctx, admission, socket, nativeSocketHelperOperations{
		start: (*exec.Cmd).Start,
		kill:  (*os.Process).Kill,
		wait:  (*exec.Cmd).Wait,
	})
}

func (executable *VerifiedExecutable) startNativeSocketHelper(ctx context.Context, admission NativeSocketAdmission, socket *os.File, operations nativeSocketHelperOperations) (int32, func() error, error) {
	if err := ctx.Err(); err != nil {
		return 0, nil, err
	}
	if !admission.marked {
		return 0, nil, fault.New(fault.Unsupported, "native socket helper descriptor isolation")
	}
	if executable == nil || executable.file == nil || socket == nil {
		return 0, nil, fault.New(fault.Invalid, "verified executable and private socket required")
	}
	if err := validateNativeSocketImage(executable.file); err != nil {
		return 0, nil, err
	}
	helper := exec.CommandContext(ctx, "/proc/self/fd/3")
	helper.Env = []string{}
	helper.ExtraFiles = []*os.File{executable.file, socket}
	if err := operations.start(helper); err != nil {
		return 0, nil, fault.New(fault.Apply, "start native socket helper")
	}
	pid := helper.Process.Pid
	if pid < 1 || pid > math.MaxInt32 {
		_ = operations.kill(helper.Process)
		_ = operations.wait(helper)
		return 0, nil, fault.New(fault.Apply, "native socket helper identity")
	}
	return int32(pid), func() error { return operations.wait(helper) }, nil
}

func validateNativeSocketImage(file *os.File) error {
	return validateNativeSocketImageWith(file, hasNoFileCapabilities)
}

func validateNativeSocketImageWith(file *os.File, noCapabilities func(*os.File) bool) error {
	info, err := file.Stat()
	if err != nil || info.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
		return fault.New(fault.Trust, "unsafe native socket helper mode")
	}
	// This helper contract is ELF only. Interpreters can reopen a script by
	// name and receive an additional script argument outside this contract.
	var header [4]byte
	if _, err := file.ReadAt(header[:], 0); err != nil || !bytes.Equal(header[:], []byte{0x7f, 'E', 'L', 'F'}) {
		return fault.New(fault.Trust, "native socket helper requires ELF")
	}
	if !noCapabilities(file) {
		return fault.New(fault.Trust, "unsafe native socket helper capabilities")
	}
	return nil
}

func hasNoFileCapabilities(file *os.File) bool {
	raw, err := file.SyscallConn()
	if err != nil {
		return false
	}
	var capabilityErr error
	if err := raw.Control(func(fd uintptr) {
		_, capabilityErr = unix.Fgetxattr(int(fd), "security.capability", nil)
	}); err != nil {
		return false
	}
	return errors.Is(capabilityErr, unix.ENODATA)
}
