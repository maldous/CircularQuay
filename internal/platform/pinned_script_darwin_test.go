//go:build darwin

package platform

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDarwinPinnedScriptPermissionRequiresExecutableSameFile(t *testing.T) {
	path, held := darwinPinnedScriptFixture(t, 0o700)
	other, _ := darwinPinnedScriptFixture(t, 0o700)
	unexecutable, denied := darwinPinnedScriptFixture(t, 0o600)
	tests := []struct {
		name    string
		path    string
		held    *os.File
		allowed bool
	}{
		{"executable same file", path, held, true},
		{"different executable with the same content", other, held, false},
		{"same file without execute permission", unexecutable, denied, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := scriptExecutionAllowed(test.held, test.path); got != test.allowed {
				t.Fatalf("script permission = %t, want %t", got, test.allowed)
			}
		})
	}
}

func TestDarwinPinnedScriptPermissionRejectsInvalidReferences(t *testing.T) {
	path, held := darwinPinnedScriptFixture(t, 0o700)
	directory := filepath.Dir(path)
	alias := filepath.Join(directory, "alias")
	if err := os.Symlink(path, alias); err != nil {
		t.Fatal(err)
	}
	closed := openDarwinPinnedScriptFixture(t, path)
	if err := closed.Close(); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name string
		path string
		held *os.File
	}{
		{"missing descriptor", path, nil},
		{"closed descriptor", path, closed},
		{"relative spelling", filepath.Base(path), held},
		{"absent path", filepath.Join(directory, "absent"), held},
		{"directory path", directory, held},
		{"symbolic link to the held file", alias, held},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if scriptExecutionAllowed(test.held, test.path) {
				t.Fatal("unexpected script permission")
			}
		})
	}
}

func TestDarwinPinnedScriptDescriptorRequiresSameRegularFile(t *testing.T) {
	path, held := darwinPinnedScriptFixture(t, 0o700)
	same := openDarwinPinnedScriptFixture(t, path)
	_, other := darwinPinnedScriptFixture(t, 0o700)
	directory := openDarwinPinnedScriptFixture(t, filepath.Dir(path))
	tests := []struct {
		name        string
		held, probe int
		allowed     bool
	}{
		{"two handles to the same file", int(held.Fd()), int(same.Fd()), true},
		{"different regular files", int(held.Fd()), int(other.Fd()), false},
		{"same directory", int(directory.Fd()), int(directory.Fd()), false},
		{"invalid retained descriptor", -1, int(same.Fd()), false},
		{"invalid probe descriptor", int(held.Fd()), -1, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := authorizedScriptDescriptor(test.held, test.probe); got != test.allowed {
				t.Fatalf("descriptor permission = %t, want %t", got, test.allowed)
			}
		})
	}
}

func darwinPinnedScriptFixture(t *testing.T, mode os.FileMode) (string, *os.File) {
	t.Helper()
	directory, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "inert")
	if err := os.WriteFile(path, []byte("synthetic file data\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path, openDarwinPinnedScriptFixture(t, path)
}

func openDarwinPinnedScriptFixture(t *testing.T, path string) *os.File {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return file
}
