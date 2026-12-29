//go:build linux

package quota

import (
	"context"
	"os"

	"github.com/maldous/CircularQuay/internal/platform"
)

// readNativeHelperQuota is the caller boundary for a separately authenticated
// helper and an already protected directory handle. It returns data only
// after the helper has exited successfully and been reaped.
func readNativeHelperQuota(ctx context.Context, admission platform.NativeSocketAdmission, executable *platform.VerifiedExecutable, directory *os.File) (Status, error) {
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	if err := validateHelperCaller(); err != nil {
		return Status{}, err
	}
	caller, child, peer, err := newHelperConnection()
	if err != nil {
		return Status{}, ErrUnsupported
	}
	defer caller.Close()
	lifetime, cancel := context.WithTimeout(ctx, helperExchangeTimeout)
	defer cancel()
	pid, wait, err := executable.StartNativeSocketHelper(lifetime, admission, child)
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
	response, exchangeErr := exchangeHelperRequest(lifetime, caller, directory, peer)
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
	realGroup := os.Getgid()
	if realGroup == 0 || realGroup != os.Getegid() {
		return ErrPrivileged
	}
	return ValidateFetchIdentity()
}

func helperOperationError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return ErrUnsupported
}
