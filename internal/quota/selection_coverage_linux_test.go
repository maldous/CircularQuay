//go:build linux

package quota

import (
	"bytes"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestPairSelectionCoverageRejectsInvalidUIDOrPath(t *testing.T) {
	if err := withPairSelection("relative", noSelectionCoverageUse(t)); err != ErrUnsupported {
		t.Fatalf("relative selection error = %v", err)
	}
	for _, uid := range []int64{-1, math.MaxUint32 + 1} {
		open := func(string, uint32, uint32) (int, error) {
			t.Fatal("invalid UID reached directory lookup")
			return -1, unix.EINVAL
		}
		if err := withPairSelectionDirectories("/unused", uid, 0, open, noSelectionCoverageUse(t)); err != ErrUnsupported {
			t.Fatalf("invalid selection UID %d returned %v", uid, err)
		}
	}
}

func TestPairSelectionCoverageRoutesDirectorySelection(t *testing.T) {
	tests := []struct {
		name            string
		refusalAt       int
		wantDirectories int
		wantOpenCalls   int
	}{
		{"user lookup refused", 1, 0, 1},
		{"admin lookup refused", 2, 1, 2},
		{"selection kept open through use", 0, 2, 2},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			fixture := newSelectionFixture(t)
			selection := selectionCoverageRoute{t: t, fixture: fixture, refusalAt: test.refusalAt}
			err := withPairSelectionDirectories(fixture.root, int64(fixture.uid), fixture.uid, selection.open, selection.use)
			selection.assertResult(t, err, test.wantDirectories, test.wantOpenCalls)
		})
	}
}

type selectionCoverageRoute struct {
	t         *testing.T
	fixture   selectionFixture
	refusalAt int
	calls     int
	opened    []int
	used      bool
}

func (route *selectionCoverageRoute) open(path string, owner, systemOwner uint32) (int, error) {
	route.t.Helper()
	route.calls++
	fixturePath := route.fixture.root
	expectedPath := route.fixture.root
	if route.calls == 2 {
		expectedPath = filepath.Join(pairSelectionAnchor, strconv.FormatUint(uint64(route.fixture.uid), 10))
		fixturePath = route.fixture.anchorRoot
	}
	if path != expectedPath || owner != route.fixture.uid || systemOwner != route.fixture.uid {
		route.t.Fatal("unexpected selection directory reference or owner")
	}
	if route.calls == route.refusalAt {
		return -1, unix.EIO
	}
	fd, err := unix.Open(fixturePath, selectionDirFlags, 0)
	if err != nil {
		route.t.Fatal(err)
	}
	route.opened = append(route.opened, fd)
	return fd, nil
}

func (route *selectionCoverageRoute) use(pair, permit []byte, epoch uint64, digest string) error {
	route.t.Helper()
	if route.refusalAt != 0 {
		route.t.Fatal("refused directories reached the consumer")
	}
	if !bytes.Equal(pair, route.fixture.pair) || !bytes.Equal(permit, route.fixture.permit) ||
		epoch != 42 || digest != route.fixture.digest {
		route.t.Fatal("consumer did not receive the exact protected fixture")
	}
	for _, fd := range route.opened {
		var info unix.Stat_t
		if err := unix.Fstat(fd, &info); err != nil {
			route.t.Fatalf("directory closed before consumption: %v", err)
		}
	}
	route.used = true
	return nil
}

func (route *selectionCoverageRoute) assertResult(t *testing.T, err error, wantDirectories, wantOpenCalls int) {
	t.Helper()
	var want error
	if route.refusalAt != 0 {
		want = unix.EIO
	}
	if err != want || route.calls != wantOpenCalls || len(route.opened) != wantDirectories || route.used != (want == nil) {
		t.Errorf("selection produced error %v, %d calls, %d acquired directories, use=%t", err, route.calls, len(route.opened), route.used)
	}
	for _, fd := range route.opened {
		assertSelectionCoverageDescriptorClosed(t, fd)
	}
}

func TestPairSelectionCoverageRefusesMissingRootDescriptor(t *testing.T) {
	open := func(path string, flags int, mode uint32) (int, error) {
		if path != "/" || flags != selectionDirFlags || mode != 0 {
			t.Fatal("unexpected root descriptor acquisition")
		}
		return -1, unix.EIO
	}
	fd, err := openSelectionDirectoryFrom("/synthetic", 1, 0, open)
	if fd != -1 || err != ErrUnsupported {
		t.Fatalf("failed root acquisition returned %d, %v", fd, err)
	}
}

func TestPairSelectionCoverageRefusesReplacedLockBeforeUse(t *testing.T) {
	fixture := newSelectionFixture(t)
	path := filepath.Join(fixture.anchorRoot, "lock")
	holder := openCoverageSelectionFile(t, path)
	read := func(user, admin int, userUID, adminUID uint32) ([]byte, []byte, pairSelectionAnchorRecord, error) {
		pair, permit, anchor, err := readPairSelection(user, admin, userUID, adminUID)
		if err != nil {
			t.Fatal(err)
		}
		if err := unix.Flock(int(holder.Fd()), unix.LOCK_EX|unix.LOCK_NB); !errors.Is(err, unix.EWOULDBLOCK) {
			t.Fatalf("shared lock was not held while reading the snapshot: %v", err)
		}
		replaceCoverageSelectionFile(t, path, nil)
		return pair, permit, anchor, nil
	}
	err := withPairSelectionFilesFrom(fixture.user, fixture.admin, fixture.uid, fixture.uid, noSelectionCoverageUse(t), read)
	if err != ErrUnsupported {
		t.Fatalf("named lock mismatch returned %v", err)
	}
	if err := unix.Flock(int(holder.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("refused selection retained its shared lock: %v", err)
	}
}

func TestPairSelectionCoverageRefusesFailedOrStaleBoundedRead(t *testing.T) {
	tests := []struct {
		name string
		read func(*testing.T, string, io.Reader, []byte) ([]byte, error)
	}{
		{"partial result with error", func(_ *testing.T, _ string, _ io.Reader, data []byte) ([]byte, error) {
			return data[:1], io.ErrUnexpectedEOF
		}},
		{"short result", func(_ *testing.T, _ string, reader io.Reader, _ []byte) ([]byte, error) {
			return io.ReadAll(io.LimitReader(reader, 1))
		}},
		{"named file replaced after reading", readCoverageSelectionThenReplace},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			fixture := newSelectionFixture(t)
			fd := -1
			read := func(reader io.Reader) ([]byte, error) {
				fd = selectionCoverageReadDescriptor(t, reader)
				return test.read(t, filepath.Join(fixture.root, "pair.json"), reader, fixture.pair)
			}
			data, err := readSelectionFileFrom(fixture.user, "pair.json", fixture.uid, 0600, read)
			if data != nil || err != ErrUnsupported {
				t.Fatalf("invalid read returned %q, %v", data, err)
			}
			assertSelectionCoverageDescriptorClosed(t, fd)
		})
	}
}

func selectionCoverageReadDescriptor(t *testing.T, reader io.Reader) int {
	t.Helper()
	limited, ok := reader.(*io.LimitedReader)
	if !ok || limited.N != pairSelectionLimit+1 {
		t.Fatal("selection reader did not retain the expected byte bound")
	}
	file, ok := limited.R.(*os.File)
	if !ok {
		t.Fatal("selection reader lost its retained file")
	}
	return int(file.Fd())
}

func readCoverageSelectionThenReplace(t *testing.T, path string, reader io.Reader, original []byte) ([]byte, error) {
	t.Helper()
	data, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(data, original) {
		t.Fatalf("unexpected fixture read: %q, %v", data, err)
	}
	replaceCoverageSelectionFile(t, path, original)
	return data, nil
}

func TestPairSelectionCoverageClosesProbeWhenRetainedOpenFails(t *testing.T) {
	fixture := newSelectionFixture(t)
	held := -1
	reopen := func(reference string, flags int, mode uint32) (int, error) {
		held = selectionCoverageProbeDescriptor(t, reference, flags, mode)
		return -1, unix.EIO
	}
	assertCoverageSelectionOpenRefused(t, fixture, reopen)
	assertSelectionCoverageDescriptorClosed(t, held)
}

func TestPairSelectionCoverageClosesBothHandlesWhenIdentityChanges(t *testing.T) {
	fixture := newSelectionFixture(t)
	held, reopened := -1, -1
	reopen := func(reference string, flags int, mode uint32) (int, error) {
		held = selectionCoverageProbeDescriptor(t, reference, flags, mode)
		fd, err := unix.Open(reference, flags, mode)
		if err != nil {
			t.Fatal(err)
		}
		reopened = fd
		replaceCoverageSelectionFile(t, filepath.Join(fixture.root, "pair.json"), fixture.pair)
		return fd, nil
	}
	assertCoverageSelectionOpenRefused(t, fixture, reopen)
	assertSelectionCoverageDescriptorClosed(t, reopened)
	assertSelectionCoverageDescriptorClosed(t, held)
}

func selectionCoverageProbeDescriptor(t *testing.T, reference string, flags int, mode uint32) int {
	t.Helper()
	number, ok := strings.CutPrefix(reference, "/proc/self/fd/")
	descriptor, err := strconv.Atoi(number)
	if !ok || err != nil || flags != unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC || mode != 0 {
		t.Fatal("unexpected retained-file reopen parameters")
	}
	var info unix.Stat_t
	if err := unix.Fstat(descriptor, &info); err != nil || info.Mode&unix.S_IFMT != unix.S_IFREG {
		t.Fatal("reopen did not reference the held regular file")
	}
	return descriptor
}

func assertCoverageSelectionOpenRefused(t *testing.T, fixture selectionFixture, reopen func(string, int, uint32) (int, error)) {
	t.Helper()
	file, state, err := openSelectionFileFrom(fixture.user, "pair.json", fixture.uid, 0600, reopen)
	if file != nil {
		_ = file.Close()
	}
	if file != nil || state != (unix.Stat_t{}) || err != ErrUnsupported {
		t.Errorf("refused open returned retained metadata or unexpected error: %v", err)
	}
}

func replaceCoverageSelectionFile(t *testing.T, path string, contents []byte) {
	t.Helper()
	if err := os.Rename(path, path+".retained"); err != nil {
		t.Fatal(err)
	}
	writeSelectionFixture(t, path, contents, 0600)
}

func openCoverageSelectionFile(t *testing.T, path string) *os.File {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return file
}

func noSelectionCoverageUse(t *testing.T) func([]byte, []byte, uint64, string) error {
	t.Helper()
	return func([]byte, []byte, uint64, string) error {
		t.Error("refused selection reached the consumer")
		return nil
	}
}

func assertSelectionCoverageDescriptorClosed(t *testing.T, fd int) {
	t.Helper()
	if fd < 0 {
		t.Fatal("expected descriptor was never acquired")
	}
	var info unix.Stat_t
	if err := unix.Fstat(fd, &info); !errors.Is(err, unix.EBADF) {
		t.Errorf("descriptor %d remained open: %v", fd, err)
	}
}
