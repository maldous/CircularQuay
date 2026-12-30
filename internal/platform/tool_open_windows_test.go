//go:build windows

package platform

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsToolOpenRefusesInvalidNameAndMissingFile(t *testing.T) {
	directory := t.TempDir()
	for _, test := range []struct {
		name     string
		filename string
		want     error
	}{
		{"embedded NUL", "invalid\x00name.exe", syscall.EINVAL},
		{"missing file", "nonexistent.exe", windows.ERROR_FILE_NOT_FOUND},
	} {
		t.Run(test.name, func(t *testing.T) {
			file, err := openToolFile(filepath.Join(directory, test.filename), os.O_RDONLY, 0)
			if file != nil {
				_ = file.Close()
				t.Fatal("refused executable open returned a file")
			}
			if !errors.Is(err, test.want) {
				t.Fatalf("executable open error = %v, want %v", err, test.want)
			}
		})
	}
}
