//go:build linux

package quota

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/maldous/CircularQuay/internal/jsondocument"

	"golang.org/x/sys/unix"
)

const (
	pairSelectionLimit   = 16 << 10
	pairSelectionAnchor  = "/etc/cq/quota"
	selectionDirFlags    = unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	selectionRegularMask = 07777
	selectionGroupWrites = 022
	selectionUnsafeLock  = 07000 | selectionGroupWrites
)

type pairSelectionAnchorRecord struct {
	Revision uint64 `json:"revision"`
	SHA256   string `json:"sha256"`
}

// withPairSelection holds the administrator's stable shared lock through the
// caller's validation and use of the selected pair. The caller verifies both
// documents' signatures and the authorization revision against this anchor.
func withPairSelection(root string, use func(pair, permit []byte, epoch uint64, activeDigest string) error) error {
	return withPairSelectionDirectories(root, int64(os.Geteuid()), 0, openSelectionDirectory, use)
}

func withPairSelectionDirectories(root string, effectiveUID int64, adminUID uint32, openDirectory func(string, uint32, uint32) (int, error), use func([]byte, []byte, uint64, string) error) (result error) {
	if effectiveUID < 0 || effectiveUID > math.MaxUint32 {
		return ErrUnsupported
	}
	uid := uint32(effectiveUID)
	user, err := openDirectory(root, uid, adminUID)
	if err != nil {
		return err
	}
	defer closeSelectionResource(func() error { return unix.Close(user) }, &result)
	anchorRoot := filepath.Join(pairSelectionAnchor, strconv.FormatInt(effectiveUID, 10))
	admin, err := openDirectory(anchorRoot, adminUID, adminUID)
	if err != nil {
		return err
	}
	defer closeSelectionResource(func() error { return unix.Close(admin) }, &result)
	return withPairSelectionFiles(user, admin, uid, adminUID, use)
}

func openSelectionDirectory(path string, owner, systemOwner uint32) (int, error) {
	return openSelectionDirectoryFrom(path, owner, systemOwner, unix.Open)
}

func openSelectionDirectoryFrom(path string, owner, systemOwner uint32, openRoot func(string, int, uint32) (int, error)) (int, error) {
	if path == "/" || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return -1, ErrUnsupported
	}
	root, err := openRoot("/", selectionDirFlags, 0)
	if err != nil {
		return -1, ErrUnsupported
	}
	return descendSelectionDirectories(root, strings.Split(path[1:], "/"), owner, systemOwner)
}

// descendSelectionDirectories takes ownership of the initial descriptor.
func descendSelectionDirectories(root int, parts []string, owner, systemOwner uint32) (int, error) {
	if !protectedSelectionAncestor(root, owner, systemOwner) {
		_ = unix.Close(root)
		return -1, ErrUnsupported
	}
	for _, name := range parts {
		next, err := unix.Openat(root, name, selectionDirFlags, 0)
		closeErr := unix.Close(root)
		if err != nil {
			return -1, ErrUnsupported
		}
		root = next
		if closeErr != nil || !protectedSelectionAncestor(root, owner, systemOwner) {
			_ = unix.Close(root)
			return -1, ErrUnsupported
		}
	}
	return root, nil
}

func protectedSelectionAncestor(directory int, owner, systemOwner uint32) bool {
	var info unix.Stat_t
	return unix.Fstat(directory, &info) == nil &&
		info.Mode&unix.S_IFMT == unix.S_IFDIR &&
		(info.Uid == owner || info.Uid == systemOwner) && info.Mode&selectionGroupWrites == 0
}

func privateSelectionDirectory(directory int, owner uint32) bool {
	var info unix.Stat_t
	return unix.Fstat(directory, &info) == nil && info.Uid == owner &&
		info.Mode == unix.S_IFDIR|0700
}

func withPairSelectionFiles(user, admin int, userUID, adminUID uint32, use func([]byte, []byte, uint64, string) error) error {
	return withPairSelectionFilesFrom(user, admin, userUID, adminUID, use, readPairSelection)
}

type pairSelectionReader func(user, admin int, userUID, adminUID uint32) ([]byte, []byte, pairSelectionAnchorRecord, error)

func withPairSelectionFilesFrom(user, admin int, userUID, adminUID uint32, use func([]byte, []byte, uint64, string) error, read pairSelectionReader) (result error) {
	if use == nil || !privateSelectionDirectory(user, userUID) {
		return ErrUnsupported
	}
	lock, lockInfo, err := openSelectionFile(admin, "lock", adminUID, 0)
	if err != nil {
		return err
	}
	defer closeSelectionResource(lock.Close, &result)
	if unix.Flock(int(lock.Fd()), unix.LOCK_SH|unix.LOCK_NB) != nil {
		return ErrUnsupported
	}
	pair, permit, anchor, err := read(user, admin, userUID, adminUID)
	if err != nil {
		return err
	}
	if !selectionFileCurrent(admin, "lock", lock, lockInfo) {
		return ErrUnsupported
	}
	return use(pair, permit, anchor.Revision, anchor.SHA256)
}

func readPairSelection(user, admin int, userUID, adminUID uint32) ([]byte, []byte, pairSelectionAnchorRecord, error) {
	pair, err := readSelectionFile(user, "pair.json", userUID, 0600)
	if err != nil {
		return nil, nil, pairSelectionAnchorRecord{}, err
	}
	permit, err := readSelectionFile(user, "authorization.json", userUID, 0600)
	if err != nil {
		return nil, nil, pairSelectionAnchorRecord{}, err
	}
	current, err := readSelectionFile(admin, "current", adminUID, 0644)
	if err != nil {
		return nil, nil, pairSelectionAnchorRecord{}, err
	}
	anchor, err := decodePairSelectionAnchor(current, permit)
	return pair, permit, anchor, err
}

func decodePairSelectionAnchor(data, permit []byte) (pairSelectionAnchorRecord, error) {
	var anchor pairSelectionAnchorRecord
	if jsondocument.Decode(data, &anchor) != nil || anchor.Revision == 0 {
		return pairSelectionAnchorRecord{}, ErrUnsupported
	}
	digest := sha256.Sum256(permit)
	if anchor.SHA256 != hex.EncodeToString(digest[:]) {
		return pairSelectionAnchorRecord{}, ErrUnsupported
	}
	return anchor, nil
}

func readSelectionFile(directory int, name string, owner, mode uint32) ([]byte, error) {
	return readSelectionFileFrom(directory, name, owner, mode, io.ReadAll)
}

func readSelectionFileFrom(directory int, name string, owner, mode uint32, read func(io.Reader) ([]byte, error)) (_ []byte, result error) {
	file, initial, err := openSelectionFile(directory, name, owner, mode)
	if err != nil {
		return nil, err
	}
	defer closeSelectionResource(file.Close, &result)
	if initial.Size <= 0 || initial.Size > pairSelectionLimit {
		return nil, ErrUnsupported
	}
	data, err := read(io.LimitReader(file, pairSelectionLimit+1))
	if err != nil || int64(len(data)) != initial.Size || !selectionFileCurrent(directory, name, file, initial) {
		return nil, ErrUnsupported
	}
	return data, nil
}

func openSelectionFile(directory int, name string, owner, mode uint32) (*os.File, unix.Stat_t, error) {
	return openSelectionFileFrom(directory, name, owner, mode, unix.Open)
}

func openSelectionFileFrom(directory int, name string, owner, mode uint32, reopen func(string, int, uint32) (int, error)) (*os.File, unix.Stat_t, error) {
	// Inspect the target before opening it to read. An O_PATH descriptor for
	// a special file or symlink has no device, FIFO, or traversal effects.
	probe, err := unix.Openat(directory, name, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, unix.Stat_t{}, ErrUnsupported
	}
	var initial unix.Stat_t
	if unix.Fstat(probe, &initial) != nil || !protectedSelectionFile(initial, owner, mode) {
		_ = unix.Close(probe)
		return nil, unix.Stat_t{}, ErrUnsupported
	}
	reference := "/proc/self/fd/" + strconv.Itoa(probe)
	fd, err := reopen(reference, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	closeErr := unix.Close(probe)
	if err != nil {
		return nil, unix.Stat_t{}, ErrUnsupported
	}
	file := os.NewFile(uintptr(fd), name)
	if closeErr != nil || !selectionFileCurrent(directory, name, file, initial) {
		_ = file.Close()
		return nil, unix.Stat_t{}, ErrUnsupported
	}
	return file, initial, nil
}

func closeSelectionResource(closeResource func() error, result *error) {
	if err := closeResource(); err != nil && *result == nil {
		*result = ErrUnsupported
	}
}

func protectedSelectionFile(info unix.Stat_t, owner, mode uint32) bool {
	if info.Mode&unix.S_IFMT != unix.S_IFREG || info.Uid != owner || info.Nlink != 1 {
		return false
	}
	if mode == 0 {
		// The stable lock can be owner-writable, with no writable peers.
		return info.Mode&selectionUnsafeLock == 0
	}
	return info.Mode&selectionRegularMask == mode
}

func selectionFileCurrent(directory int, name string, file *os.File, initial unix.Stat_t) bool {
	var held, named unix.Stat_t
	return unix.Fstat(int(file.Fd()), &held) == nil &&
		unix.Fstatat(directory, name, &named, unix.AT_SYMLINK_NOFOLLOW) == nil &&
		sameSelectionFile(initial, held) && sameSelectionFile(initial, named)
}

func sameSelectionFile(before, after unix.Stat_t) bool {
	return before.Dev == after.Dev && before.Ino == after.Ino && before.Mode == after.Mode &&
		before.Uid == after.Uid && before.Nlink == after.Nlink && before.Size == after.Size &&
		before.Mtim == after.Mtim && before.Ctim == after.Ctim
}
