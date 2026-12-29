package platform

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestToolAdmissionPublicRunRefusesCanceledContext(t *testing.T) {
	spec := inertTool(t)
	spec.ValidateSelected = func(string) error {
		t.Fatal("pre-canceled invocation reached executable selection")
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := RunVerifiedTool(ctx, spec); !errors.Is(err, context.Canceled) {
		t.Fatalf("public invocation cancellation = %v", err)
	}
}

func TestToolAdmissionRefusesClosedExecutableBeforeRun(t *testing.T) {
	spec := inertTool(t)
	file, resolved, _, err := openVerifiedExecutable(spec.Path)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	argv := append([]string{spec.Path}, spec.Args...)
	err = spec.runAdmitted(context.Background(), file, resolved, argv, func(*exec.Cmd) error {
		t.Fatal("closed executable reached the runner")
		return nil
	})
	if !fault.Is(err, fault.Trust) {
		t.Fatalf("closed executable admission = %v", err)
	}
}

func TestToolAdmissionRefusesMissingInvocationName(t *testing.T) {
	spec := inertTool(t)
	file, resolved, before, err := openVerifiedExecutable(spec.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	// The held file still matches the configured digest. The invocation name
	// independently needs to refer to this same file.
	spec.Path = filepath.Join(spec.Dir, "missing-invocation")
	completionFault(t, admitToolImage(spec, file, resolved, before), fault.Trust, "tool identity changed")
}

func TestToolAdmissionLaunchInputsWithholdMissingExecutable(t *testing.T) {
	work := inertWorkload(t)
	work.Command[0] = filepath.Join(work.Directory, "missing-executable")
	args, environment, directory, err := launchInputs(work, model.Generation{}, nil)
	completionFault(t, err, fault.Trust, "trusted executable permissions")
	if args != nil || environment != nil || directory != "" {
		t.Fatal("unavailable executable produced partial launch inputs")
	}
}

func TestToolAdmissionKeepsRequiredWindowsEnvironment(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("native environment entries are specific to Windows")
	}
	const systemRoot = `C:\synthetic-root`
	const windowsDir = `C:\synthetic-windows`
	t.Setenv("SystemRoot", systemRoot)
	t.Setenv("WINDIR", windowsDir)
	t.Setenv("CQ_UNRELATED_TEST_ENV", "should not be inherited")
	got, err := Environment(map[string]string{"APP_MODE": "synthetic"}, model.Generation{})
	want := []string{"APP_MODE=synthetic", "SystemRoot=" + systemRoot, "WINDIR=" + windowsDir}
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("clean Windows environment = %q, %v; want %q", got, err, want)
	}
}
