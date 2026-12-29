//go:build linux && !android

package platform

import (
	"context"
	"os"
	"os/exec"
	"strconv"

	"github.com/maldous/CircularQuay/internal/fault"
)

func selectedToolReference(file *os.File, _ string) string {
	return "/proc/self/fd/" + strconv.FormatUint(uint64(file.Fd()), 10)
}

func retainedToolCommand(ctx context.Context, file *os.File, _ string) (*exec.Cmd, error) {
	// The first ExtraFiles entry is descriptor 3 in the child. Bind startup
	// to the checked open file even if the original name is replaced. Never
	// retry a failed descriptor launch by the original name.
	if !sameToolFile(file, selectedToolReference(file, "")) {
		return nil, fault.New(fault.Trust, "tool descriptor unavailable")
	}
	cmd := exec.CommandContext(ctx, "/proc/self/fd/3")
	cmd.ExtraFiles = []*os.File{file}
	return cmd, nil
}
