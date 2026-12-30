//go:build (!linux || android) && !darwin

package platform

import (
	"context"
	"os"
	"os/exec"
)

// Other hosts retain their native command semantics.
func runPinnedScript(context.Context, *os.File, string, []string, func(*exec.Cmd) error) (bool, error) {
	return false, nil
}
