//go:build linux

package platform

import (
	"context"
	"errors"
	"flag"
	"math"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/unix"
)

const (
	socketAdmissionFixture  = "CQ_TEST_SOCKET_ADMISSION_MARKER"
	socketAdmissionMarkerFD = 101
)

func TestNativeSocketAdmissionRefusesBeforeStart(t *testing.T) {
	admission, err := admitNativeSocketHelpers(func(first, last, flags uint) error {
		if first != 3 || last != math.MaxUint32 || flags != unix.CLOSE_RANGE_CLOEXEC {
			t.Fatalf("descriptor operation = %d, %d, %d", first, last, flags)
		}
		return unix.ENOSYS
	})
	if !fault.Is(err, fault.Unsupported) {
		t.Fatalf("setup failure = %v", err)
	}
	pid, wait, err := (&VerifiedExecutable{}).StartNativeSocketHelper(context.Background(), admission, nil)
	if pid != 0 || wait != nil || !fault.Is(err, fault.Unsupported) {
		t.Fatalf("unadmitted launch = pid %d, wait set %t, error %v", pid, wait != nil, err)
	}
}

func TestNativeSocketAdmissionRetainsCallerFileAcrossExecBoundary(t *testing.T) {
	marker := os.Getenv(socketAdmissionFixture)
	if marker != "" {
		checkSocketAdmissionCaller(t, marker)
		return
	}
	file, err := os.CreateTemp(t.TempDir(), "owned-marker")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString("synthetic marker"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	probe := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNativeSocketAdmissionRetainsCallerFileAcrossExecBoundary$")
	// The caller is a separate instance of this same test binary. Let Go's
	// test driver collect its real admission counters in the parent profile.
	// The marker remains the only environment value forwarded to the child.
	if dir := flag.Lookup("test.gocoverdir"); testing.CoverMode() != "" && dir != nil && dir.Value.String() != "" {
		probe.Args = append(probe.Args, "-test.gocoverdir="+dir.Value.String())
	}
	probe.Env = []string{socketAdmissionFixture + "=" + file.Name()}
	probe.ExtraFiles = make([]*os.File, socketAdmissionMarkerFD-2)
	probe.ExtraFiles[len(probe.ExtraFiles)-1] = file
	if out, err := probe.CombinedOutput(); err != nil {
		t.Fatalf("startup admission fixture: %v\n%s", err, out)
	}
}

func checkSocketAdmissionCaller(t *testing.T, marker string) {
	t.Helper()
	requireMarkerFlags(t, 0)
	admission, err := AdmitNativeSocketHelpers()
	if err != nil || !admission.marked {
		t.Fatalf("startup admission: %v", err)
	}
	requireMarkerFlags(t, unix.FD_CLOEXEC)
	file := os.NewFile(socketAdmissionMarkerFD, "owned marker")
	defer file.Close()
	var contents [16]byte
	n, err := file.ReadAt(contents[:], 0)
	if err != nil || string(contents[:n]) != "synthetic marker" {
		t.Fatalf("caller lost access to its original file: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNativeSocketAdmissionProbe$")
	child.Env = []string{socketAdmissionFixture + "=" + marker}
	explicit, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer explicit.Close()
	child.ExtraFiles = []*os.File{explicit, explicit}
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("descriptor inheritance fixture: %v\n%s", err, out)
	}
}

func requireMarkerFlags(t *testing.T, expected int) {
	t.Helper()
	flags, err := unix.FcntlInt(socketAdmissionMarkerFD, unix.F_GETFD, 0)
	if err != nil || flags&unix.FD_CLOEXEC != expected {
		t.Fatalf("owned marker close-on-exec = %#x, %v, want %#x", flags, err, expected)
	}
}

func TestNativeSocketAdmissionProbe(t *testing.T) {
	marker := os.Getenv(socketAdmissionFixture)
	if marker == "" {
		return
	}
	requireNoInheritedMarker(t, marker)
	for _, descriptor := range []int{3, 4} {
		flags, err := unix.FcntlInt(uintptr(descriptor), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC != 0 {
			t.Fatalf("explicit mapping %d: flags %#x, error %v", descriptor, flags, err)
		}
	}
}

func requireNoInheritedMarker(t *testing.T, marker string) {
	t.Helper()
	var expected, actual unix.Stat_t
	if err := unix.Stat(marker, &expected); err != nil {
		t.Fatal(err)
	}
	err := unix.Fstat(socketAdmissionMarkerFD, &actual)
	if err != nil && !errors.Is(err, unix.EBADF) {
		t.Fatal(err)
	}
	if err == nil && actual.Dev == expected.Dev && actual.Ino == expected.Ino {
		t.Fatal("a subsequent exec inherited the caller's owned marker")
	}
}
