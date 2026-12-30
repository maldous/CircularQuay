//go:build darwin

package platform

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// retainedScriptSource is the fixed interpreter directive for the first
// ExtraFiles entry, which is descriptor 3 in the Darwin child.
const retainedScriptSource = ". /dev/fd/3"

func scriptExecutionAllowed(file *os.File, resolved string) bool {
	if !filepath.IsAbs(resolved) {
		return false
	}
	// SyscallConn rejects a nil file. Control checks that it remains open.
	held, err := file.SyscallConn()
	if err != nil {
		return false
	}
	// Check execute authorization on the resolved name, then bind that
	// check to the retained script. The probe is never used to read content.
	probe, err := unix.Open(resolved, unix.O_EXEC|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false
	}

	var allowed bool
	err = held.Control(func(fd uintptr) {
		allowed = authorizedScriptDescriptor(int(fd), probe)
	})
	return unix.Close(probe) == nil && err == nil && allowed
}

func authorizedScriptDescriptor(held, probe int) bool {
	var original, checked unix.Stat_t
	if unix.Fstat(held, &original) != nil || unix.Fstat(probe, &checked) != nil {
		return false
	}
	if original.Mode&unix.S_IFMT != unix.S_IFREG || checked.Mode&unix.S_IFMT != unix.S_IFREG ||
		original.Dev != checked.Dev || original.Ino != checked.Ino {
		return false
	}
	var volume unix.Statfs_t
	return unix.Fstatfs(held, &volume) == nil && volume.Flags&unix.MNT_NOEXEC == 0
}

func trustedShell(_ *os.File, info os.FileInfo) bool {
	return ownerID(info) == 0 && info.Mode()&(os.ModeSetuid|os.ModeSetgid) == 0
}
