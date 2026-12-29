package platform

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
)

// ToolInvocation carries a single caller-authorized operation. Args excludes
// argv[0]. Callers own the argument grammar, permits and stream limits.
// SHA256 binds a registered image when supplied. An unpinned image still
// requires native ownership, ancestor, alias and file permission checks.
type ToolInvocation struct {
	Path           string
	SHA256         string
	Args           []string
	Dir            string
	Env            []string
	Stdin          io.Reader
	Stdout, Stderr io.Writer
	WaitDelay      time.Duration

	// ValidateSelected can only narrow admission. It receives the retained
	// object's native reference for additional checks such as Git privileges.
	ValidateSelected func(string) error

	// Only the workload path can request pinned script semantics. Native
	// provider and audit operations never select an interpreter here.
	workload bool
}

// RunVerifiedTool keeps the file under review open through completion. Only
// the selected program and explicit environment are eligible. The caller
// handles nonzero exits, bounded output and public error classification.
func RunVerifiedTool(ctx context.Context, spec ToolInvocation) error {
	return runVerifiedTool(ctx, spec, (*exec.Cmd).Run)
}

func runVerifiedTool(ctx context.Context, spec ToolInvocation, run func(*exec.Cmd) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if spec.Env == nil || spec.WaitDelay <= 0 || run == nil {
		return fault.New(fault.Invalid, "explicit tool environment and pipe deadline required")
	}
	// Freeze the authorized vector before admission. Empty environments must
	// stay non-nil to prevent os/exec from inheriting the parent's environment.
	argv := append([]string{spec.Path}, spec.Args...)
	env := slices.Clone(spec.Env)
	if !validToolInputs(argv, env, spec.Dir) {
		return fault.New(fault.Invalid, "invalid tool invocation")
	}
	file, resolved, before, err := openVerifiedExecutableWithOperations(spec.Path, filepath.EvalSymlinks, openToolFile)
	if err != nil {
		return err
	}
	defer file.Close()
	if err := admitToolImage(spec, file, resolved, before); err != nil {
		return err
	}
	spec.Env = env
	return spec.runAdmitted(ctx, file, resolved, argv, run)
}

func (spec ToolInvocation) runAdmitted(ctx context.Context, file *os.File, resolved string, argv []string, run func(*exec.Cmd) error) error {
	start := func(cmd *exec.Cmd) error {
		cmd.Dir, cmd.Env, cmd.WaitDelay = spec.Dir, spec.Env, spec.WaitDelay
		cmd.Stdin, cmd.Stdout, cmd.Stderr = spec.Stdin, spec.Stdout, spec.Stderr
		if err := ctx.Err(); err != nil {
			return err
		}
		return run(cmd)
	}
	if spec.workload && spec.SHA256 != "" {
		if handled, err := runPinnedScript(ctx, file, resolved, argv, start); handled {
			return err
		}
	}
	cmd, err := retainedToolCommand(ctx, file, resolved)
	if err != nil {
		return err
	}
	// Keep the caller's spelling for multi-call programs without a PATH search.
	cmd.Args = argv
	return start(cmd)
}

func validToolInputs(argv, env []string, directory string) bool {
	return validToolStrings(argv) && validToolStrings(env) && !strings.ContainsRune(directory, 0)
}

func validToolStrings(values []string) bool {
	for _, value := range values {
		if strings.ContainsRune(value, 0) {
			return false
		}
	}
	return true
}

func admitToolImage(spec ToolInvocation, file *os.File, resolved string, before os.FileInfo) error {
	if spec.ValidateSelected != nil {
		if err := spec.ValidateSelected(selectedToolReference(file, resolved)); err != nil {
			return err
		}
	}
	if err := verifySelectedTool(spec, file, resolved, before); err != nil {
		return err
	}
	named, err := os.Stat(spec.Path)
	if err != nil || !unchangedVerifiedFile(before, named) || !before.ModTime().Equal(named.ModTime()) {
		return fault.New(fault.Trust, "tool identity changed")
	}
	return nil
}

func verifySelectedTool(spec ToolInvocation, file *os.File, resolved string, before os.FileInfo) error {
	if spec.SHA256 != "" {
		pin, err := expectedExecutableDigest(spec.Path, spec.SHA256)
		if err != nil {
			return err
		}
		return verifyOpenedExecutable(file, resolved, before, pin, defaultExecutableBoundaryOperations())
	}
	if !stableVerifiedExecutable(file, resolved, before) {
		return fault.New(fault.Trust, "tool identity changed")
	}
	return nil
}

func sameToolFile(file *os.File, name string) bool {
	named, err := os.Stat(name)
	held, statErr := file.Stat()
	return err == nil && statErr == nil && os.SameFile(named, held)
}
