//go:build linux

package quota

import (
	"context"
	"errors"
	"os"
	"testing"

	"golang.org/x/sys/unix"
)

func TestQuotaDirectoryNativeStatusHonorsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	status, err := NativeContext(ctx).Status(t.TempDir())
	assertCanceledQuotaStatus(t, status, err)
}

func TestQuotaDirectoryCancellationClosesOpenedDirectory(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	provider := NativeContext(ctx).(nativeProvider)
	path := t.TempDir()
	var directory *os.File
	open := func(candidate string) (*os.File, error) {
		var err error
		directory, err = openQuotaDirectory(candidate)
		if err != nil {
			t.Fatalf("open synthetic directory: %v", err)
		}
		t.Cleanup(func() { _ = directory.Close() })
		cancel()
		return directory, nil
	}

	status, err := provider.statusWithDirectory(path, func() error { return nil }, open, failQuotaRead(t))
	assertCanceledQuotaStatus(t, status, err)
	assertQuotaDirectoryClosed(t, directory)
}

func TestQuotaDirectoryRejectsOpenFailure(t *testing.T) {
	path := t.TempDir()
	attempted := false
	directory, err := openQuotaDirectoryWithOperation(path, func(base int, candidate string, how *unix.OpenHow) (int, error) {
		attempted = true
		want := unix.OpenHow{
			Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
			Resolve: unix.RESOLVE_NO_SYMLINKS,
		}
		if candidate != path || base != unix.AT_FDCWD || *how != want {
			t.Fatal("quota directory open did not retain its path and restrictions")
		}
		return -1, os.ErrPermission
	})
	if !attempted {
		t.Fatal("private fixture did not reach the directory open")
	}
	if directory != nil || !errors.Is(err, ErrUnsupported) {
		t.Fatalf("directory = %v, error = %v; want no descriptor and an unsupported error", directory, err)
	}
}

func TestQuotaDirectoryRejectsAndClosesMismatchedDescriptor(t *testing.T) {
	path := t.TempDir()
	unrelated, err := unix.Open(t.TempDir(), unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}

	directory, err := openQuotaDirectoryWithOperation(path, func(int, string, *unix.OpenHow) (int, error) {
		return unrelated, nil
	})
	if directory != nil {
		_ = directory.Close()
		t.Fatal("quota directory admission returned a mismatched descriptor")
	}
	var info unix.Stat_t
	if statErr := unix.Fstat(unrelated, &info); !errors.Is(statErr, unix.EBADF) {
		_ = unix.Close(unrelated)
		t.Fatalf("mismatched descriptor remained open: %v", statErr)
	}
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("mismatched directory error = %v; want unsupported", err)
	}
}

func assertQuotaDirectoryClosed(t *testing.T, directory *os.File) {
	t.Helper()
	if directory == nil {
		t.Fatal("no quota directory was opened")
	}
	if _, err := directory.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("quota directory remained open: %v", err)
	}
}
