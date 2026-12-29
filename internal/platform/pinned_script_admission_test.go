//go:build (linux && !android) || darwin

package platform

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
)

func TestPinnedScriptAdmissionRejectsClosedDescriptor(t *testing.T) {
	work := pinnedArgumentScriptWorkload(t, 0o700)
	file, path, _, err := openVerifiedExecutable(work.Command[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if scriptExecutionAllowed(file, path) {
		t.Fatal("closed script reference admitted")
	}
	handled, err := runPinnedScript(context.Background(), file, path, work.Command, refuseScriptStart(t))
	if !handled || !fault.Is(err, fault.Trust) {
		t.Fatalf("header read failure permitted fallback: handled=%t err=%v", handled, err)
	}
}

func TestPinnedShellRefusesUnavailableInterpreter(t *testing.T) {
	ops := shellOperations{open: func(path string) (*os.File, string, os.FileInfo, error) {
		if path != "/bin/sh" {
			t.Fatal("unexpected shell")
		}
		return nil, "", nil, os.ErrNotExist
	}}
	if err := ops.run(context.Background(), nil, nil, refuseScriptStart(t)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("shell open failure = %v", err)
	}
}

func TestPinnedShellRejectsUntrustedSubstitution(t *testing.T) {
	work := pinnedArgumentScriptWorkload(t, 0o700)
	var held *os.File
	ops := shellOperations{open: func(string) (*os.File, string, os.FileInfo, error) {
		file, resolved, info, err := openVerifiedExecutable(work.Command[0])
		held = file
		return file, resolved, info, err
	}}
	completionFault(t, ops.run(context.Background(), nil, nil, refuseScriptStart(t)), fault.Trust, "untrusted system interpreter")
	assertInterpreterClosed(t, held)
}

func TestPinnedShellClosesInterpreterOnCommandError(t *testing.T) {
	var held *os.File
	ops := shellOperations{
		open: openVerifiedExecutable,
		command: func(_ context.Context, file *os.File, _ string) (*exec.Cmd, error) {
			held = file
			return nil, os.ErrPermission
		},
	}
	if err := ops.run(context.Background(), nil, nil, refuseScriptStart(t)); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("command error = %v", err)
	}
	assertInterpreterClosed(t, held)
}

func refuseScriptStart(t *testing.T) func(*exec.Cmd) error {
	t.Helper()
	return func(*exec.Cmd) error {
		t.Fatal("refused script reached launch")
		return nil
	}
}

func assertInterpreterClosed(t *testing.T, file *os.File) {
	t.Helper()
	if file == nil {
		t.Fatal("missing interpreter descriptor")
	}
	if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("interpreter remained open")
	}
}
