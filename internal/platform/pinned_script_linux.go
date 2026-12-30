//go:build linux && !android

package platform

import (
	"os"

	"golang.org/x/sys/unix"
)

// The retained system interpreter occupies descriptor 3 on Linux.
const retainedScriptSource = ". /proc/self/fd/4"

func scriptExecutionAllowed(file *os.File, _ string) bool {
	// Do not offer interpreted execution under securebits restrictions or
	// when their state cannot be determined. Check effective execute access
	// (including noexec) on the held script, never on a replacement name.
	bits, err := unix.PrctlRetInt(unix.PR_GET_SECUREBITS, 0, 0, 0, 0)
	if err != nil || bits != 0 || !sameToolFile(file, selectedToolReference(file, "")) {
		return false
	}
	return unix.Faccessat2(int(file.Fd()), "", unix.X_OK, unix.AT_EMPTY_PATH|unix.AT_EACCESS) == nil
}

func trustedShell(file *os.File, info os.FileInfo) bool {
	// Use the same native ELF, non-set-ID and file capability restrictions
	// as other retained native helpers, with a root-owned system interpreter.
	return ownerID(info) == 0 && validateNativeSocketImage(file) == nil
}
