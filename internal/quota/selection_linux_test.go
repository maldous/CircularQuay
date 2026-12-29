//go:build linux

package quota

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

type selectionFixture struct {
	root, anchorRoot string
	user, admin      int
	uid              uint32
	pair, permit     []byte
	digest           string
}

func newSelectionFixture(t *testing.T) selectionFixture {
	t.Helper()
	root := t.TempDir()
	selection := filepath.Join(root, "selection")
	anchor := filepath.Join(root, "anchor")
	for _, path := range []string{selection, anchor} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	uid := uint32(os.Geteuid())
	user := fixtureSelectionDirectory(t, root, "selection", uid)
	admin := fixtureSelectionDirectory(t, root, "anchor", uid)
	t.Cleanup(func() { _ = unix.Close(user) })
	t.Cleanup(func() { _ = unix.Close(admin) })
	fixture := selectionFixture{
		root: selection, anchorRoot: anchor, user: user, admin: admin, uid: uid,
		pair: []byte("synthetic pair"), permit: []byte("synthetic authorization"),
	}
	digest := sha256.Sum256(fixture.permit)
	fixture.digest = hex.EncodeToString(digest[:])
	writeSelectionFixture(t, filepath.Join(selection, "pair.json"), fixture.pair, 0600)
	writeSelectionFixture(t, filepath.Join(selection, "authorization.json"), fixture.permit, 0600)
	writeSelectionFixture(t, filepath.Join(anchor, "lock"), nil, 0600)
	current := []byte(fmt.Sprintf(`{"revision":42,"sha256":%q}`, fixture.digest))
	writeSelectionFixture(t, filepath.Join(anchor, "current"), current, 0644)
	return fixture
}

func fixtureSelectionDirectory(t *testing.T, root, name string, owner uint32) int {
	t.Helper()
	fd, err := unix.Open(root, selectionDirFlags, 0)
	if err != nil {
		t.Fatal(err)
	}
	directory, err := descendSelectionDirectories(fd, []string{name}, owner, owner)
	if err != nil {
		t.Fatal(err)
	}
	return directory
}

func writeSelectionFixture(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func (fixture selectionFixture) use(callback func([]byte, []byte, uint64, string) error) error {
	return withPairSelectionFiles(fixture.user, fixture.admin, fixture.uid, fixture.uid, callback)
}

func assertSelectionRefused(t *testing.T, fixture selectionFixture) {
	t.Helper()
	err := fixture.use(func([]byte, []byte, uint64, string) error {
		t.Error("rejected selection reached callback")
		return nil
	})
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("selection error = %v", err)
	}
}

func TestPairSelectionSnapshotKeepsSyntheticLockThroughUse(t *testing.T) {
	fixture := newSelectionFixture(t)
	writer, err := os.Open(filepath.Join(fixture.anchorRoot, "lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	end := errors.New("synthetic callback result")
	err = fixture.use(func(pair, permit []byte, epoch uint64, digest string) error {
		if string(pair) != string(fixture.pair) || string(permit) != string(fixture.permit) ||
			epoch != 42 || digest != fixture.digest {
			t.Fatal("selection did not preserve the exact snapshot")
		}
		if err := unix.Flock(int(writer.Fd()), unix.LOCK_EX|unix.LOCK_NB); !errors.Is(err, unix.EWOULDBLOCK) {
			t.Errorf("exclusive lock was not blocked: %v", err)
		}
		if err := fixture.use(func([]byte, []byte, uint64, string) error { return nil }); err != nil {
			t.Errorf("second reader could not share the lock: %v", err)
		}
		return end
	})
	if !errors.Is(err, end) {
		t.Fatalf("callback error did not propagate: %v", err)
	}
	if err := unix.Flock(int(writer.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("shared lock survived callback: %v", err)
	}
	assertSelectionRefused(t, fixture)
}

func TestPairSelectionRejectsInvalidFileState(t *testing.T) {
	tests := []struct {
		name, file string
		admin      bool
		mutate     func(*testing.T, string)
	}{
		{"missing pair", "pair.json", false, removeSelectionFixture},
		{"symlink authorization", "authorization.json", false, symlinkSelectionFixture},
		{"multiple links", "pair.json", false, linkSelectionFixture},
		{"nonregular file", "pair.json", false, fifoSelectionFixture},
		{"insecure authorization", "authorization.json", false, func(t *testing.T, path string) {
			writeSelectionFixture(t, path, []byte("synthetic authorization"), 0644)
		}},
		{"empty pair", "pair.json", false, func(t *testing.T, path string) {
			writeSelectionFixture(t, path, nil, 0600)
		}},
		{"oversized pair", "pair.json", false, func(t *testing.T, path string) {
			writeSelectionFixture(t, path, make([]byte, pairSelectionLimit+1), 0600)
		}},
		{"current is symlink", "current", true, symlinkSelectionFixture},
		{"current has wrong mode", "current", true, func(t *testing.T, path string) {
			if err := os.Chmod(path, 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"lock is writable by peers", "lock", true, func(t *testing.T, path string) {
			if err := os.Chmod(path, 0660); err != nil {
				t.Fatal(err)
			}
		}},
		{"lock is missing", "lock", true, removeSelectionFixture},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			fixture := newSelectionFixture(t)
			directory := fixture.root
			if test.admin {
				directory = fixture.anchorRoot
			}
			test.mutate(t, filepath.Join(directory, test.file))
			assertSelectionRefused(t, fixture)
		})
	}
}

func removeSelectionFixture(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
}

func symlinkSelectionFixture(t *testing.T, path string) {
	t.Helper()
	if err := os.Rename(path, path+".original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path+".original", path); err != nil {
		t.Fatal(err)
	}
}

func linkSelectionFixture(t *testing.T, path string) {
	t.Helper()
	if err := os.Link(path, path+".link"); err != nil {
		t.Fatal(err)
	}
}

func fifoSelectionFixture(t *testing.T, path string) {
	t.Helper()
	removeSelectionFixture(t, path)
	if err := unix.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestPairSelectionRejectsAuthorizationByteMismatch(t *testing.T) {
	fixture := newSelectionFixture(t)
	path := filepath.Join(fixture.root, "authorization.json")
	writeSelectionFixture(t, path, append(fixture.permit, '\n'), 0600)
	assertSelectionRefused(t, fixture)
}

func TestPairSelectionAcceptsDocumentAtLimit(t *testing.T) {
	fixture := newSelectionFixture(t)
	pair := make([]byte, pairSelectionLimit)
	writeSelectionFixture(t, filepath.Join(fixture.root, "pair.json"), pair, 0600)
	err := fixture.use(func(data, _ []byte, _ uint64, _ string) error {
		if len(data) != len(pair) {
			t.Fatalf("pair length = %d, want %d", len(data), len(pair))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestPairSelectionAnchorRejectsInvalidJSON(t *testing.T) {
	permit := []byte("synthetic authorization")
	digest := sha256.Sum256(permit)
	pin := hex.EncodeToString(digest[:])
	invalid := []string{
		`{"revision":0,"sha256":%q}`,
		`{"revision":18446744073709551616,"sha256":%q}`,
		`{"revision":1e2,"sha256":%q}`,
		`{"revision":"42","sha256":%q}`,
		`{"revision":null,"sha256":%q}`,
		`{"revision":1,"revision":2,"sha256":%q}`,
		`{"revision":1,"SHA256":%q}`,
		`{"revision":1,"sha256":%q,"extra":false}`,
		`{"revision":1,"sha256":%q}{}`,
		`{"sha256":%q}`,
	}
	for _, shape := range invalid {
		data := []byte(fmt.Sprintf(shape, pin))
		if _, err := decodePairSelectionAnchor(data, permit); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("invalid anchor accepted: %s", data)
		}
	}
	uppercase := []byte(fmt.Sprintf(`{"revision":42,"sha256":%q}`, strings.ToUpper(pin)))
	if _, err := decodePairSelectionAnchor(uppercase, permit); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("uppercase digest accepted: %v", err)
	}
}

func TestPairSelectionRejectsInsecureDirectories(t *testing.T) {
	fixture := newSelectionFixture(t)
	if err := os.Chmod(fixture.root, 0755); err != nil {
		t.Fatal(err)
	}
	assertSelectionRefused(t, fixture)
	root := filepath.Dir(fixture.root)
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(fixture.root, alias); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{alias, alias + "/../alias", "relative"} {
		if fd, err := openSelectionDirectory(path, fixture.uid, fixture.uid); err == nil {
			_ = unix.Close(fd)
			t.Fatalf("directory path accepted: %q", path)
		}
	}
	t.Run("symlink under protected ancestry", func(t *testing.T) {
		assertSyntheticDirectoryRejected(t, root, "alias", fixture.uid)
	})
	t.Run("wrong admin owner", func(t *testing.T) {
		assertSyntheticDirectoryRejected(t, root, "anchor", fixture.uid+1)
	})
	t.Run("writable descendant", func(t *testing.T) {
		if err := os.Chmod(fixture.anchorRoot, 0770); err != nil {
			t.Fatal(err)
		}
		assertSyntheticDirectoryRejected(t, root, "anchor", fixture.uid)
	})
}

func assertSyntheticDirectoryRejected(t *testing.T, path, name string, owner uint32) {
	t.Helper()
	root, err := unix.Open(path, selectionDirFlags, 0)
	if err != nil {
		t.Fatal(err)
	}
	if fd, err := descendSelectionDirectories(root, []string{name}, owner, owner); err == nil {
		_ = unix.Close(fd)
		t.Fatal("insecure anchor ancestry accepted")
	}
}

func TestPairSelectionPropagatesCloseFailureAfterSuccess(t *testing.T) {
	existing := errors.New("synthetic validation failure")
	closeFailure := func() error { return errors.New("synthetic close failure") }
	result := existing
	closeSelectionResource(closeFailure, &result)
	if !errors.Is(result, existing) {
		t.Fatalf("validation failure lost: %v", result)
	}
	result = nil
	closeSelectionResource(closeFailure, &result)
	if !errors.Is(result, ErrUnsupported) {
		t.Fatalf("close failure was not propagated: %v", result)
	}
}
