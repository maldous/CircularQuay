//go:build linux

package quota

import (
	"context"
	"net"
	"os"

	"github.com/maldous/CircularQuay/internal/platform"
	"golang.org/x/sys/unix"
)

type helperLifecycleOperations struct {
	validate func() error
	connect  func() (*net.UnixConn, *os.File, unix.Ucred, error)
	start    func(*platform.VerifiedExecutable, context.Context, platform.NativeSocketAdmission, *os.File) (int32, func() error, error)
	exchange func(context.Context, *net.UnixConn, *os.File, unix.Ucred) ([helperResponseSize]byte, error)
}

// readNativeHelperQuota is the caller boundary for a separately authenticated
// helper and an already protected directory handle. It returns data only
// after the helper has exited successfully and been reaped.
func readNativeHelperQuota(ctx context.Context, admission platform.NativeSocketAdmission, executable *platform.VerifiedExecutable, directory *os.File) (Status, error) {
	operations := helperLifecycleOperations{
		validate: validateHelperCaller,
		connect:  newHelperConnection,
		start:    (*platform.VerifiedExecutable).StartNativeSocketHelper,
		exchange: exchangeHelperRequest,
	}
	return readNativeHelperQuotaWithOperations(ctx, admission, executable, directory, operations)
}

func readNativeHelperQuotaWithOperations(ctx context.Context, admission platform.NativeSocketAdmission, executable *platform.VerifiedExecutable, directory *os.File, operations helperLifecycleOperations) (Status, error) {
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	if err := operations.validate(); err != nil {
		return Status{}, err
	}
	caller, child, peer, err := operations.connect()
	if err != nil {
		return Status{}, ErrUnsupported
	}
	defer caller.Close()
	lifetime, cancel := context.WithTimeout(ctx, helperExchangeTimeout)
	defer cancel()
	pid, wait, err := operations.start(executable, lifetime, admission, child)
	closeErr := child.Close()
	if err != nil {
		return Status{}, helperOperationError(lifetime)
	}
	if closeErr != nil {
		cancel()
		_ = wait()
		return Status{}, ErrUnsupported
	}
	peer.Pid = pid
	response, exchangeErr := operations.exchange(lifetime, caller, directory, peer)
	operationErr := helperOperationError(lifetime)
	if exchangeErr != nil {
		cancel()
	}
	waitErr := wait()
	if exchangeErr != nil {
		return Status{}, operationErr
	}
	if waitErr != nil || lifetime.Err() != nil {
		return Status{}, helperOperationError(lifetime)
	}
	return decodeHelperResponse(response[:])
}

func validateHelperCaller() error {
	// SO_PEERCRED records effective IDs, while SO_PASSCRED reports real IDs.
	// The native helper also requires the same unprivileged group throughout.
	return validateHelperCallerWithGroups(os.Getgid(), os.Getegid(), ValidateFetchIdentity)
}

func validateHelperCallerWithGroups(realGroup, effectiveGroup int, validateIdentity func() error) error {
	if realGroup == 0 || realGroup != effectiveGroup {
		return ErrPrivileged
	}
	return validateIdentity()
}

func helperOperationError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return ErrUnsupported
}
