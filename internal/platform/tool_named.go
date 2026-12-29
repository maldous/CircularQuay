//go:build !linux || android

package platform

import (
	"context"
	"os"
	"os/exec"

	"github.com/maldous/CircularQuay/internal/fault"
)

func selectedToolReference(_ *os.File, resolved string) string { return resolved }

// These platforms launch by name. Reconcile the exact native name with the
// retained object after command construction, including any OS extension
// resolution. This check alone cannot make pathname startup atomic.
func retainedToolCommand(ctx context.Context, file *os.File, resolved string) (*exec.Cmd, error) {
	cmd := exec.CommandContext(ctx, resolved)
	if cmd.Err != nil || cmd.Path != resolved || !sameToolFile(file, cmd.Path) {
		return nil, fault.New(fault.Trust, "tool reference changed")
	}
	return cmd, nil
}
