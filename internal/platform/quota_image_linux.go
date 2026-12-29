//go:build linux

package platform

import (
	"bufio"
	"debug/elf"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/unix"
)

const quotaHelperImageName = "cq-quota-helper"

// OpenQuotaImage verifies an already authorized quota helper image and returns
// the same open file for descriptor-based execution. The caller supplies the
// authenticated digest and length and owns the lifetime of the returned handle.
func OpenQuotaImage(root, digest string, size int64) (*VerifiedExecutable, error) {
	return openQuotaImage(root, digest, size, openQuotaImageRoot)
}

func openQuotaImage(root, digest string, size int64, openRoot func(string, uint32) (int, error)) (*VerifiedExecutable, error) {
	euid := int64(os.Geteuid())
	if euid <= 0 || euid > math.MaxUint32 || !validQuotaImageSelection(root, digest, size) {
		return nil, fault.New(fault.Trust, "invalid quota helper image selection")
	}
	uid := uint32(euid)
	rootFD, err := openRoot(root, uid)
	if err != nil {
		return nil, fault.New(fault.Trust, "quota helper root")
	}
	defer unix.Close(rootFD)
	if !trustedQuotaImageDirectory(rootFD, uid, true) {
		return nil, fault.New(fault.Trust, "quota helper root permissions")
	}
	digestFD, err := openQuotaImageEntry(rootFD, digest, unix.O_PATH|unix.O_DIRECTORY)
	if err != nil {
		return nil, fault.New(fault.Trust, "quota helper digest directory")
	}
	defer unix.Close(digestFD)
	if !trustedQuotaImageDirectory(digestFD, uid, true) {
		return nil, fault.New(fault.Trust, "quota helper digest directory permissions")
	}
	return verifyQuotaImage(digestFD, filepath.Join(root, digest, quotaHelperImageName), digest, size, uid)
}

func validQuotaImageSelection(root, digest string, size int64) bool {
	if !filepath.IsAbs(root) || root == "/" || filepath.Clean(root) != root || strings.ContainsRune(root, 0) {
		return false
	}
	if len(digest) != 64 || strings.ToLower(digest) != digest || size <= 0 || !withinExecutableReadBound(size) {
		return false
	}
	_, err := expectedExecutableDigest(root, digest)
	return err == nil
}

type quotaRootOperations struct {
	open    func(string, int, uint32) (int, error)
	openAt  func(int, string, int, uint32) (int, error)
	trusted func(int, uint32, bool) bool
	close   func(int) error
}

func openQuotaImageRoot(root string, uid uint32) (int, error) {
	return openQuotaImageRootWithOperations(root, uid, quotaRootOperations{
		open: unix.Open, openAt: unix.Openat, trusted: trustedQuotaImageDirectory, close: unix.Close,
	})
}

func openQuotaImageRootWithOperations(root string, uid uint32, ops quotaRootOperations) (int, error) {
	const flags = unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	current, err := ops.open("/", flags, 0)
	if err != nil {
		return -1, err
	}
	for _, part := range strings.Split(strings.TrimPrefix(root, "/"), "/") {
		if !ops.trusted(current, uid, false) {
			_ = ops.close(current)
			return -1, fault.New(fault.Trust, "quota helper root ancestry")
		}
		next, err := ops.openAt(current, part, flags, 0)
		closeErr := ops.close(current)
		if err != nil {
			return -1, err
		}
		if closeErr != nil {
			_ = ops.close(next)
			return -1, closeErr
		}
		current = next
	}
	return current, nil
}

func trustedQuotaImageDirectory(fd int, uid uint32, private bool) bool {
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return false
	}
	if private {
		return st.Uid == uid && st.Mode&0o7777 == 0o700
	}
	// On Linux the group mode bits bound the effective POSIX ACL mask.
	return (st.Uid == 0 || st.Uid == uid) && st.Mode&0o022 == 0
}

func openQuotaImageEntry(parentFD int, name string, flags uint64) (int, error) {
	return unix.Openat2(parentFD, name, &unix.OpenHow{
		Flags:   flags | unix.O_CLOEXEC | unix.O_NOFOLLOW,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	})
}

func verifyQuotaImage(directory int, path, digest string, size int64, uid uint32) (*VerifiedExecutable, error) {
	var before unix.Stat_t
	ops := defaultExecutableBoundaryOperations()
	ops.open = func(path string) (*os.File, string, os.FileInfo, error) {
		return openQuotaImageFile(directory, path, size, uid, &before)
	}
	executable, err := openVerifiedExecutableCapability(path, digest, ops)
	if err != nil {
		return nil, err
	}
	if !staticQuotaELF(executable.file, size) || !sameQuotaImage(executable.file, before) || !hasNoFileCapabilities(executable.file) {
		_ = executable.Close()
		return nil, fault.New(fault.Trust, "quota helper requires a stable static native executable")
	}
	return executable, nil
}

func openQuotaImageFile(directory int, path string, size int64, uid uint32, before *unix.Stat_t) (*os.File, string, os.FileInfo, error) {
	if unix.Fstatat(directory, quotaHelperImageName, before, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		!trustedQuotaImageFile(*before, uid, size) {
		return nil, "", nil, fault.New(fault.Trust, "quota helper image permissions or length")
	}
	return openAdmittedQuotaImageFile(directory, path, *before, quotaImageFileOperations{
		open: openQuotaImageEntry, newFile: os.NewFile, stat: (*os.File).Stat, close: (*os.File).Close,
	})
}

type quotaImageFileOperations struct {
	open    func(int, string, uint64) (int, error)
	newFile func(uintptr, string) *os.File
	stat    func(*os.File) (os.FileInfo, error)
	close   func(*os.File) error
}

func openAdmittedQuotaImageFile(directory int, path string, before unix.Stat_t, ops quotaImageFileOperations) (*os.File, string, os.FileInfo, error) {
	fd, err := ops.open(directory, quotaHelperImageName, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOCTTY)
	if err != nil {
		return nil, "", nil, fault.New(fault.Trust, "open quota helper image")
	}
	file := ops.newFile(uintptr(fd), path)
	info, err := ops.stat(file)
	if err != nil || !sameQuotaImage(file, before) {
		_ = ops.close(file)
		return nil, "", nil, fault.New(fault.Trust, "quota helper image changed")
	}
	return file, path, info, nil
}

func trustedQuotaImageFile(st unix.Stat_t, uid uint32, size int64) bool {
	return st.Mode == unix.S_IFREG|0o500 && st.Uid == uid && st.Nlink == 1 && st.Size == size
}

func sameQuotaImage(file *os.File, before unix.Stat_t) bool {
	var after unix.Stat_t
	return unix.Fstat(int(file.Fd()), &after) == nil && after.Dev == before.Dev && after.Ino == before.Ino &&
		trustedQuotaImageFile(after, before.Uid, before.Size) && after.Mtim == before.Mtim && after.Ctim == before.Ctim
}

type quotaELFArchitecture struct {
	class   elf.Class
	machine elf.Machine
	data    elf.Data
}

func quotaHelperArchitecture(arch string) quotaELFArchitecture {
	switch arch {
	case "386":
		return quotaELFArchitecture{elf.ELFCLASS32, elf.EM_386, elf.ELFDATA2LSB}
	case "arm":
		return quotaELFArchitecture{elf.ELFCLASS32, elf.EM_ARM, elf.ELFDATA2LSB}
	case "arm64":
		return quotaELFArchitecture{elf.ELFCLASS64, elf.EM_AARCH64, elf.ELFDATA2LSB}
	case "amd64":
		return quotaELFArchitecture{elf.ELFCLASS64, elf.EM_X86_64, elf.ELFDATA2LSB}
	case "loong64":
		return quotaELFArchitecture{elf.ELFCLASS64, elf.EM_LOONGARCH, elf.ELFDATA2LSB}
	case "ppc64le":
		return quotaELFArchitecture{elf.ELFCLASS64, elf.EM_PPC64, elf.ELFDATA2LSB}
	case "riscv64":
		return quotaELFArchitecture{elf.ELFCLASS64, elf.EM_RISCV, elf.ELFDATA2LSB}
	case "s390x":
		return quotaELFArchitecture{elf.ELFCLASS64, elf.EM_S390, elf.ELFDATA2MSB}
	default:
		return quotaELFArchitecture{}
	}
}

func staticQuotaELF(file io.ReaderAt, size int64) bool {
	if size <= 0 {
		return false
	}
	image, err := elf.NewFile(io.NewSectionReader(file, 0, size))
	if err != nil {
		return false
	}
	native := quotaHelperArchitecture(runtime.GOARCH)
	actual := quotaELFArchitecture{image.Class, image.Machine, image.Data}
	if actual != native || (image.Type != elf.ET_EXEC && image.Type != elf.ET_DYN) {
		return false
	}
	return validQuotaELFPrograms(image, uint64(size))
}

func validQuotaELFPrograms(image *elf.File, size uint64) bool {
	hasEntry, hasDynamic := false, false
	for _, program := range image.Progs {
		if !quotaProgramInImage(program, size) {
			return false
		}
		switch program.Type {
		case elf.PT_INTERP:
			return false
		case elf.PT_DYNAMIC:
			if !singleStaticTable(image, program, hasDynamic) {
				return false
			}
			hasDynamic = true
		case elf.PT_LOAD:
			hasEntry = hasEntry || quotaELFContainsEntry(image.Entry, program)
		}
	}
	return hasEntry
}

func quotaProgramInImage(program *elf.Prog, size uint64) bool {
	return program.Off <= size && program.Filesz <= size-program.Off
}

func quotaELFContainsEntry(entry uint64, program *elf.Prog) bool {
	return program.Flags&elf.PF_X != 0 && entry >= program.Vaddr && entry-program.Vaddr < program.Filesz
}

func singleStaticTable(image *elf.File, program *elf.Prog, seen bool) bool {
	return !seen && quotaELFHasNoDependencies(image, program)
}

func quotaELFHasNoDependencies(image *elf.File, program *elf.Prog) bool {
	entrySize := uint64(16)
	if image.Class == elf.ELFCLASS32 {
		entrySize = 8
	}
	if program.Filesz%entrySize != 0 {
		return false
	}
	// Read the loaded dynamic table, even when sections have been stripped.
	entries := bufio.NewReader(program.Open())
	var entry [16]byte
	for remaining := program.Filesz; remaining > 0; remaining -= entrySize {
		if _, err := io.ReadFull(entries, entry[:entrySize]); err != nil {
			return false
		}
		switch quotaELFDynamicTag(image, entry) {
		case uint64(elf.DT_NULL):
			return true
		case uint64(elf.DT_NEEDED), uint64(elf.DT_AUXILIARY), uint64(elf.DT_FILTER), uint64(elf.DT_AUDIT), uint64(elf.DT_DEPAUDIT):
			return false
		}
	}
	return false
}

func quotaELFDynamicTag(image *elf.File, entry [16]byte) uint64 {
	if image.Class == elf.ELFCLASS32 {
		return uint64(image.ByteOrder.Uint32(entry[:4]))
	}
	return image.ByteOrder.Uint64(entry[:8])
}
