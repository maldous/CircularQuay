//go:build !windows

package platform

import "os"

func openToolFile(path string, flags int, mode os.FileMode) (*os.File, error) {
	return openInParent(path, flags, mode)
}
