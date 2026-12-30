//go:build (linux && !android) || darwin

package platform

import (
	"context"
	"io"
	"os"
	"os/exec"
	"runtime"

	"github.com/maldous/CircularQuay/internal/fault"
)

const pinnedShellHeader = "#!/bin/sh\n"

// runPinnedScript handles only an exact, already digest-verified sh workload.
// A kernel shebang launch replaces argv[0] with the descriptor pathname. The
// fixed dot command reads that same descriptor, while the next operand gives
// sh the configured $0. No caller input becomes part of the shell program.
// Once selected, failures must never cause another launch by name.
func runPinnedScript(ctx context.Context, file *os.File, resolved string, argv []string, start func(*exec.Cmd) error) (bool, error) {
	var header [len(pinnedShellHeader)]byte
	n, err := file.ReadAt(header[:], 0)
	if err != nil && err != io.EOF {
		return true, fault.New(fault.Trust, "workload header unavailable")
	}
	if string(header[:n]) != pinnedShellHeader {
		return false, nil
	}
	// Securebits and effective credentials are per-thread. Keep the same
	// native thread from the access decision through process creation.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// The digest pass consumed the file. Some native /dev/fd entries
	// duplicate the open description, including the current read offset.
	if _, err := file.Seek(0, io.SeekStart); err != nil || !scriptExecutionAllowed(file, resolved) {
		return true, fault.New(fault.Trust, "script execution denied")
	}
	interpreter := shellOperations{open: openVerifiedExecutable, command: retainedToolCommand}
	return true, interpreter.run(ctx, file, argv, start)
}

type shellOperations struct {
	open    func(string) (*os.File, string, os.FileInfo, error)
	command func(context.Context, *os.File, string) (*exec.Cmd, error)
}

func (ops shellOperations) run(ctx context.Context, script *os.File, argv []string, start func(*exec.Cmd) error) error {
	const shell = "/bin/sh"
	interpreter, resolved, info, err := ops.open(shell)
	if err != nil {
		return err
	}
	defer interpreter.Close()
	if !trustedShell(interpreter, info) || !stableVerifiedExecutable(interpreter, resolved, info) {
		return fault.New(fault.Trust, "untrusted system interpreter")
	}
	cmd, err := ops.command(ctx, interpreter, resolved)
	if err != nil {
		return err
	}
	cmd.ExtraFiles = append(cmd.ExtraFiles, script)
	cmd.Args = append([]string{shell, "-c", retainedScriptSource}, argv...)
	return start(cmd)
}
