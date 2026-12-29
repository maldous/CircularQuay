//go:build linux

package platform

import (
	"bytes"
	"debug/elf"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/unix"
)

func TestQuotaImageCoverageArchitecture(t *testing.T) {
	for arch, want := range map[string]quotaELFArchitecture{
		"386":     {elf.ELFCLASS32, elf.EM_386, elf.ELFDATA2LSB},
		"arm":     {elf.ELFCLASS32, elf.EM_ARM, elf.ELFDATA2LSB},
		"arm64":   {elf.ELFCLASS64, elf.EM_AARCH64, elf.ELFDATA2LSB},
		"amd64":   {elf.ELFCLASS64, elf.EM_X86_64, elf.ELFDATA2LSB},
		"loong64": {elf.ELFCLASS64, elf.EM_LOONGARCH, elf.ELFDATA2LSB},
		"ppc64le": {elf.ELFCLASS64, elf.EM_PPC64, elf.ELFDATA2LSB},
		"riscv64": {elf.ELFCLASS64, elf.EM_RISCV, elf.ELFDATA2LSB},
		"s390x":   {elf.ELFCLASS64, elf.EM_S390, elf.ELFDATA2MSB},
		"other":   {},
	} {
		if got := quotaHelperArchitecture(arch); got != want {
			t.Errorf("architecture %q = %+v, want %+v", arch, got, want)
		}
	}
}

func TestQuotaImageCoverageProgramExtents(t *testing.T) {
	if staticQuotaELF(bytes.NewReader(nil), 0) {
		t.Fatal("empty image admitted")
	}
	file := &elf.File{FileHeader: elf.FileHeader{Entry: 0x1000}}
	load := &elf.Prog{ProgHeader: elf.ProgHeader{
		Type: elf.PT_LOAD, Off: 32, Filesz: 64, Vaddr: 0x1000, Flags: elf.PF_X,
	}}
	file.Progs = []*elf.Prog{load}
	if !validQuotaELFPrograms(file, 96) {
		t.Fatal("in-range executable entry refused")
	}
	if validQuotaELFPrograms(file, 95) {
		t.Fatal("segment extending beyond file admitted")
	}
	file.Entry = 0x1040
	if validQuotaELFPrograms(file, 96) {
		t.Fatal("entry immediately past executable segment admitted")
	}
	file.Entry = 0x1000
	load.Flags = elf.PF_R
	if validQuotaELFPrograms(file, 96) {
		t.Fatal("entry inside a non-executable segment admitted")
	}
}

func TestQuotaImageCoverageStaticTable32(t *testing.T) {
	for _, test := range []struct {
		name string
		tags []elf.DynTag
		want bool
	}{
		{name: "static relocation", tags: []elf.DynTag{elf.DT_RELA, elf.DT_NULL}, want: true},
		{name: "dependency", tags: []elf.DynTag{elf.DT_NEEDED, elf.DT_NULL}},
		{name: "filter", tags: []elf.DynTag{elf.DT_FILTER, elf.DT_NULL}},
	} {
		t.Run(test.name, func(t *testing.T) {
			data := quotaELFFixture(t, quotaHelperArchitecture("386"), elf.PT_DYNAMIC, test.tags)
			image := quotaCoverageReadELF(t, data)
			table := image.Progs[1]
			if got := quotaELFHasNoDependencies(image, table); got != test.want {
				t.Fatalf("ELF32 table result = %t, want %t", got, test.want)
			}
			if singleStaticTable(image, table, true) {
				t.Fatal("second dynamic table admitted")
			}
		})
	}
}

func TestQuotaImageCoverageMalformedStaticTable(t *testing.T) {
	tags := []elf.DynTag{elf.DT_RELA, elf.DT_NULL}
	data := quotaELFFixture(t, quotaHelperArchitecture("amd64"), elf.PT_DYNAMIC, tags)
	t.Run("truncated read", func(t *testing.T) {
		image := quotaCoverageReadELF(t, data[:len(data)-2])
		if quotaELFHasNoDependencies(image, image.Progs[1]) {
			t.Fatal("truncated dynamic data admitted")
		}
	})
	t.Run("partial entry layout", func(t *testing.T) {
		image := quotaCoverageReadELF(t, data)
		table := image.Progs[1]
		table.Filesz--
		if quotaELFHasNoDependencies(image, table) {
			t.Fatal("nonintegral dynamic entry size admitted")
		}
	})
}

func quotaCoverageReadELF(t *testing.T, data []byte) *elf.File {
	t.Helper()
	image, err := elf.NewFile(bytes.NewReader(data))
	requireQuotaFixture(t, err)
	return image
}

func TestQuotaImageCoverageRetainedMetadata(t *testing.T) {
	path := filepath.Join(t.TempDir(), "inert")
	requireQuotaFixture(t, os.WriteFile(path, []byte("inert"), 0o500))
	file, err := os.Open(path)
	requireQuotaFixture(t, err)
	t.Cleanup(func() { _ = file.Close() })

	var actual unix.Stat_t
	requireQuotaFixture(t, unix.Fstat(int(file.Fd()), &actual))
	if !sameQuotaImage(file, actual) {
		t.Fatal("retained file no longer matches its own metadata")
	}
	for _, alter := range []func(*unix.Stat_t){
		func(st *unix.Stat_t) { st.Ino++ },
		func(st *unix.Stat_t) { st.Size++ },
		func(st *unix.Stat_t) { st.Mtim.Sec++ },
		func(st *unix.Stat_t) { st.Ctim.Sec++ },
	} {
		changed := actual
		alter(&changed)
		if sameQuotaImage(file, changed) {
			t.Fatal("changed retained-file metadata was accepted")
		}
	}
	if trustedQuotaImageDirectory(int(file.Fd()), actual.Uid, true) || trustedQuotaImageDirectory(-1, actual.Uid, true) {
		t.Fatal("regular file or invalid descriptor treated as a trusted directory")
	}
}

func TestQuotaImageCoverageRootWalk(t *testing.T) {
	const parent, child, owner = 7, 8, 1000
	var closed []int
	ops := quotaRootOperations{
		open: func(string, int, uint32) (int, error) { return parent, nil },
		trusted: func(fd int, uid uint32, private bool) bool {
			return fd == parent && uid == owner && !private
		},
		openAt: func(fd int, part string, _ int, _ uint32) (int, error) {
			if fd == parent && part == "pair" {
				return child, nil
			}
			return -1, unix.ENOENT
		},
		close: func(fd int) error {
			closed = append(closed, fd)
			return nil
		},
	}
	fd, err := openQuotaImageRootWithOperations("/pair", owner, ops)
	requireQuotaFixture(t, err)
	if fd != child || !slices.Equal(closed, []int{parent}) {
		t.Fatalf("successful walk returned descriptor %d, closed %v", fd, closed)
	}
	fd, err = openQuotaImageRootWithOperations("/missing", owner, ops)
	if fd != -1 || !errors.Is(err, unix.ENOENT) || !slices.Equal(closed, []int{parent, parent}) {
		t.Fatalf("missing path component returned descriptor %d, error %v, closed %v", fd, err, closed)
	}
}

func TestQuotaImageCoverageRootOpenFailure(t *testing.T) {
	ops := quotaRootOperations{
		open: func(path string, flags int, mode uint32) (int, error) {
			assertQuotaDirectoryOpenFlags(t, flags, mode)
			if path != "/" {
				t.Fatalf("unexpected root open: %q", path)
			}
			return -1, unix.EACCES
		},
	}
	fd, err := openQuotaImageRootWithOperations("/pair", 1000, ops)
	if fd != -1 || !errors.Is(err, unix.EACCES) {
		t.Fatalf("root open denial returned descriptor %d, error %v", fd, err)
	}
}

func TestQuotaImageCoverageRootCloseFailure(t *testing.T) {
	const parent, child, owner = 7, 8, 1000
	var closed []int
	ops := quotaRootOperations{
		open: func(string, int, uint32) (int, error) { return parent, nil },
		trusted: func(fd int, uid uint32, private bool) bool {
			return fd == parent && uid == owner && !private
		},
		openAt: func(fd int, part string, flags int, mode uint32) (int, error) {
			assertQuotaDirectoryOpenFlags(t, flags, mode)
			if fd != parent || part != "pair" {
				t.Fatalf("unexpected child open: %d, %q", fd, part)
			}
			return child, nil
		},
		close: func(fd int) error {
			closed = append(closed, fd)
			if fd == parent {
				return unix.EIO
			}
			return nil
		},
	}
	fd, err := openQuotaImageRootWithOperations("/pair", owner, ops)
	if fd != -1 || !errors.Is(err, unix.EIO) || !slices.Equal(closed, []int{parent, child}) {
		t.Fatalf("root close failure returned descriptor %d, error %v, closed %v", fd, err, closed)
	}
}

func assertQuotaDirectoryOpenFlags(t *testing.T, flags int, mode uint32) {
	t.Helper()
	const want = unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	if flags != want || mode != 0 {
		t.Fatalf("unexpected directory flags or mode: %x, %o", flags, mode)
	}
}

func TestQuotaImageCoverageImageOpenFailure(t *testing.T) {
	const directory = 7
	ops := quotaImageFileOperations{
		open: func(fd int, name string, flags uint64) (int, error) {
			const want = unix.O_RDONLY | unix.O_NONBLOCK | unix.O_NOCTTY
			if fd != directory || name != quotaHelperImageName || flags != want {
				t.Fatalf("unexpected image open: %d, %q, %x", fd, name, flags)
			}
			return -1, unix.EXDEV
		},
	}
	file, path, info, err := openAdmittedQuotaImageFile(directory, "/pair/fixture", unix.Stat_t{}, ops)
	assertQuotaImageOpenRefused(t, file, path, info, err, "open quota helper image")
}

func TestQuotaImageCoverageImageStatFailure(t *testing.T) {
	const directory, descriptor, location = 7, 8, "/pair/fixture"
	inert := new(os.File)
	closed := 0
	ops := quotaImageFileOperations{
		open: func(int, string, uint64) (int, error) { return descriptor, nil },
		newFile: func(fd uintptr, path string) *os.File {
			if fd != descriptor || path != location {
				t.Fatalf("unexpected descriptor conversion: %d, %q", fd, path)
			}
			return inert
		},
		stat: func(file *os.File) (os.FileInfo, error) {
			if file != inert {
				t.Fatal("stat received a different file")
			}
			return nil, unix.EBADF
		},
		close: func(file *os.File) error {
			if file != inert {
				t.Fatal("close received a different file")
			}
			closed++
			return nil
		},
	}
	file, path, info, err := openAdmittedQuotaImageFile(directory, location, unix.Stat_t{}, ops)
	assertQuotaImageOpenRefused(t, file, path, info, err, "quota helper image changed")
	if closed != 1 {
		t.Fatalf("failed admission closed the opened file %d times, want 1", closed)
	}
}

func assertQuotaImageOpenRefused(t *testing.T, file *os.File, path string, info os.FileInfo, err error, operation string) {
	t.Helper()
	completionFault(t, err, fault.Trust, operation)
	if file != nil || path != "" || info != nil {
		t.Fatal("refused image returned a file, path, or metadata")
	}
}
