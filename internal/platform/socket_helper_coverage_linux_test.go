//go:build linux

package platform

import (
	"context"
	"errors"
	"math"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/unix"
)

func TestNativeSocketHelperCoverageAdmission(t *testing.T) {
	calls := 0
	admission, err := admitNativeSocketHelpers(func(first, last, flags uint) error {
		calls++
		if first != 3 || last != math.MaxUint32 || flags != unix.CLOSE_RANGE_CLOEXEC {
			t.Fatalf("descriptor marking = (%d, %d, %#x)", first, last, flags)
		}
		return nil
	})
	if err != nil || !admission.marked || calls != 1 {
		t.Fatalf("admission = %#v, error = %v, calls = %d", admission, err, calls)
	}
}

func TestNativeSocketHelperCoverageAdmissionRefusal(t *testing.T) {
	admission, err := admitNativeSocketHelpers(func(uint, uint, uint) error { return unix.ENOSYS })
	assertPlatformFileProcessFault(t, err, fault.Unsupported, "native socket helper descriptor isolation")
	var executable *VerifiedExecutable
	pid, wait, err := executable.StartNativeSocketHelper(t.Context(), admission, nil)
	requireNoSocketHelper(t, pid, wait)
	assertPlatformFileProcessFault(t, err, fault.Unsupported, "native socket helper descriptor isolation")
}

func TestNativeSocketHelperCoverageCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	var executable *VerifiedExecutable
	pid, wait, err := executable.StartNativeSocketHelper(ctx, NativeSocketAdmission{}, nil)
	requireNoSocketHelper(t, pid, wait)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled admission returned %v, want context cancellation", err)
	}
}

func TestNativeSocketHelperCoverageRefusesIncompleteOrInvalidImage(t *testing.T) {
	file := socketHelperCoverageFile(t, []byte("not an ELF image"))
	executable := &VerifiedExecutable{file: file}
	for _, test := range []struct {
		name       string
		executable *VerifiedExecutable
		socket     *os.File
		faultKind  fault.Kind
		operation  string
	}{
		{"no executable", nil, file, fault.Invalid, "verified executable and private socket required"},
		{"no retained file", &VerifiedExecutable{}, file, fault.Invalid, "verified executable and private socket required"},
		{"no socket", executable, nil, fault.Invalid, "verified executable and private socket required"},
		{"invalid image", executable, file, fault.Trust, "native socket helper requires ELF"},
	} {
		t.Run(test.name, func(t *testing.T) {
			pid, wait, err := test.executable.StartNativeSocketHelper(t.Context(), NativeSocketAdmission{marked: true}, test.socket)
			requireNoSocketHelper(t, pid, wait)
			assertPlatformFileProcessFault(t, err, test.faultKind, test.operation)
		})
	}
}

func TestNativeSocketHelperCoverageValidatesImage(t *testing.T) {
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), 0, nil)
	file := socketHelperCoverageFile(t, data)
	if err := validateNativeSocketImage(file); err != nil {
		t.Fatalf("inert native image rejected: %v", err)
	}
	shortImage := socketHelperCoverageFile(t, data[:3])
	assertPlatformFileProcessFault(t, validateNativeSocketImage(shortImage), fault.Trust, "native socket helper requires ELF")
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	assertPlatformFileProcessFault(t, validateNativeSocketImage(file), fault.Trust, "unsafe native socket helper mode")
}

func TestNativeSocketHelperCoverageRejectsImageCapabilityEvidence(t *testing.T) {
	file := socketHelperTestImage(t)
	checked := false
	err := validateNativeSocketImageWith(file, func(candidate *os.File) bool {
		if candidate != file {
			t.Fatal("capability check did not receive the retained file")
		}
		checked = true
		return false
	})
	assertPlatformFileProcessFault(t, err, fault.Trust, "unsafe native socket helper capabilities")
	if !checked {
		t.Fatal("capability check was skipped")
	}
}

func TestNativeSocketHelperCoverageRefusesCapabilityReadErrors(t *testing.T) {
	closed := socketHelperCoverageFile(t, nil)
	if err := closed.Close(); err != nil {
		t.Fatal(err)
	}
	if hasNoFileCapabilities(nil) || hasNoFileCapabilities(closed) {
		t.Fatal("a missing or unreadable descriptor established absence of capabilities")
	}
}

func TestNativeSocketHelperCoverageStartFailure(t *testing.T) {
	image := socketHelperTestImage(t)
	socket := socketHelperCoverageFile(t, nil)
	executable := &VerifiedExecutable{file: image}
	pid, wait, err := executable.startNativeSocketHelper(t.Context(), NativeSocketAdmission{marked: true}, socket, nativeSocketHelperOperations{
		start: func(cmd *exec.Cmd) error {
			assertNativeSocketCommand(t, cmd, image, socket)
			return os.ErrPermission
		},
	})
	requireNoSocketHelper(t, pid, wait)
	assertPlatformFileProcessFault(t, err, fault.Apply, "start native socket helper")
}

func TestNativeSocketHelperCoverageReapsInvalidProcess(t *testing.T) {
	image := socketHelperTestImage(t)
	socket := socketHelperCoverageFile(t, nil)
	executable := &VerifiedExecutable{file: image}
	aboveMax := int64(math.MaxInt32) + 1
	for _, processID := range []int{0, int(aboveMax)} {
		var calls []string
		process := &os.Process{Pid: processID}
		pid, wait, err := executable.startNativeSocketHelper(t.Context(), NativeSocketAdmission{marked: true}, socket, nativeSocketHelperOperations{
			start: func(cmd *exec.Cmd) error {
				cmd.Process = process
				calls = append(calls, "start")
				return nil
			},
			kill: func(target *os.Process) error {
				if target != process {
					t.Fatal("kill did not receive the mock process")
				}
				calls = append(calls, "kill")
				return os.ErrPermission
			},
			wait: func(cmd *exec.Cmd) error {
				if cmd.Process != process {
					t.Fatal("wait did not receive the mock command")
				}
				calls = append(calls, "wait")
				return os.ErrInvalid
			},
		})
		requireNoSocketHelper(t, pid, wait)
		assertPlatformFileProcessFault(t, err, fault.Apply, "native socket helper identity")
		if !slices.Equal(calls, []string{"start", "kill", "wait"}) {
			t.Fatalf("invalid PID %d lifecycle = %v", processID, calls)
		}
	}
}

func TestNativeSocketHelperCoverageReturnsWaitToCaller(t *testing.T) {
	image := socketHelperTestImage(t)
	socket := socketHelperCoverageFile(t, nil)
	executable := &VerifiedExecutable{file: image}
	var started *exec.Cmd
	waits := 0
	pid, wait, err := executable.startNativeSocketHelper(t.Context(), NativeSocketAdmission{marked: true}, socket, nativeSocketHelperOperations{
		start: func(cmd *exec.Cmd) error {
			assertNativeSocketCommand(t, cmd, image, socket)
			started = cmd
			cmd.Process = &os.Process{Pid: 73}
			return nil
		},
		wait: func(cmd *exec.Cmd) error {
			if cmd != started {
				t.Fatal("wait did not retain the started command")
			}
			waits++
			return os.ErrPermission
		},
	})
	if err != nil || pid != 73 || wait == nil || waits != 0 {
		t.Fatalf("synthetic start returned pid %d, wait set %t, waits %d, error %v", pid, wait != nil, waits, err)
	}
	if err := wait(); !errors.Is(err, os.ErrPermission) || waits != 1 {
		t.Fatalf("caller's wait returned %v after %d calls", err, waits)
	}
}

func assertNativeSocketCommand(t *testing.T, cmd *exec.Cmd, image, socket *os.File) {
	t.Helper()
	if cmd.Path != "/proc/self/fd/3" || !slices.Equal(cmd.Args, []string{"/proc/self/fd/3"}) {
		t.Fatalf("helper command path = %q, arguments = %v", cmd.Path, cmd.Args)
	}
	if cmd.Env == nil || len(cmd.Env) != 0 {
		t.Fatal("helper did not have an explicit empty environment")
	}
	if cmd.Cancel == nil || !slices.Equal(cmd.ExtraFiles, []*os.File{image, socket}) {
		t.Fatal("helper lost context cancellation or the exact retained descriptors")
	}
}

func socketHelperTestImage(t *testing.T) *os.File {
	t.Helper()
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), 0, nil)
	return socketHelperCoverageFile(t, data)
}

func socketHelperCoverageFile(t *testing.T, data []byte) *os.File {
	t.Helper()
	file, err := os.CreateTemp(t.TempDir(), "socket-helper-image")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	if _, err := file.Write(data); err != nil {
		t.Fatal(err)
	}
	return file
}

func requireNoSocketHelper(t *testing.T, pid int32, wait func() error) {
	t.Helper()
	if pid != 0 || wait != nil {
		t.Fatalf("refused helper returned pid %d and wait set %t", pid, wait != nil)
	}
}
