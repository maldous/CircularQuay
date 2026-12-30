//go:build windows

package platform

import (
	"os"

	"golang.org/x/sys/windows"
)

// openToolFile keeps a read-only sharing lock for the life of the selected
// program. Existing writers, pending deletes and final reparse points must
// not be followed. The caller also checks all path components and file IDs.
func openToolFile(path string, _ int, _ os.FileMode) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_EXECUTE,
		windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(handle), path), nil
}
