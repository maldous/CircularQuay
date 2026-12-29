//go:build linux

package platform

import (
	"bytes"
	"crypto/sha256"
	"debug/elf"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/unix"
)

func TestOpenQuotaImageRetainsInertNativeELF(t *testing.T) {
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), 0, nil)
	fixture := newQuotaImageFixture(t, data, data)
	image, err := fixture.open(int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = image.Close() })
	if err := os.Rename(fixture.path(), fixture.path()+".retained"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fixture.path(), []byte("inert replacement"), 0o500); err != nil {
		t.Fatal(err)
	}
	held := make([]byte, len(data))
	if _, err := image.file.ReadAt(held, 0); err != nil || !bytes.Equal(held, data) {
		t.Fatalf("retained image changed after rename and replacement: %v", err)
	}
}

func TestOpenQuotaImageRefusesInvalidSelection(t *testing.T) {
	pin := strings.Repeat("a", 64)
	for _, name := range []string{"relative", "/", "/pair/.", "/pair/", "/pair/../pair", "/pair\x00"} {
		image, err := OpenQuotaImage(name, pin, 1)
		assertQuotaImageRefused(t, image, err)
	}
	for _, digest := range []string{pin[:63], strings.ToUpper(pin), strings.Repeat("g", 64)} {
		image, err := OpenQuotaImage("/pair", digest, 1)
		assertQuotaImageRefused(t, image, err)
	}
	for _, size := range []int64{-1, 0, maxVerifiedExecutableBytes + 1} {
		image, err := OpenQuotaImage("/pair", pin, size)
		assertQuotaImageRefused(t, image, err)
	}
}

func TestOpenQuotaImageRefusesLengthDigestAndUnsafeMode(t *testing.T) {
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), 0, nil)
	size := int64(len(data))
	changed := bytes.Clone(data)
	changed[len(changed)-1] = 1
	t.Run("length", func(t *testing.T) {
		image, err := newQuotaImageFixture(t, data, data).open(size + 1)
		assertQuotaImageRefused(t, image, err)
	})
	t.Run("digest", func(t *testing.T) {
		image, err := newQuotaImageFixture(t, data, changed).open(size)
		assertQuotaImageRefused(t, image, err)
	})
	for _, mode := range []os.FileMode{0o400, 0o501, 0o700, 0o500 | os.ModeSetuid, 0o500 | os.ModeSetgid} {
		fixture := newQuotaImageFixture(t, data, data)
		requireQuotaFixture(t, os.Chmod(fixture.path(), mode))
		image, err := fixture.open(size)
		assertQuotaImageRefused(t, image, err)
	}
}

func TestOpenQuotaImageRefusesAliasesAndExposedDirectories(t *testing.T) {
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), 0, nil)
	for _, test := range []struct {
		name   string
		change func(*testing.T, quotaImageFixture)
	}{
		{"hard link", addQuotaImageLink},
		{"helper symlink", replaceQuotaImageWithLink},
		{"digest symlink", replaceQuotaDigestWithLink},
		{"root mode", func(t *testing.T, f quotaImageFixture) { requireQuotaFixture(t, os.Chmod(f.root, 0o750)) }},
		{"digest mode", func(t *testing.T, f quotaImageFixture) { requireQuotaFixture(t, os.Chmod(f.directory(), 0o750)) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			fixture := newQuotaImageFixture(t, data, data)
			test.change(t, fixture)
			image, err := fixture.open(int64(len(data)))
			assertQuotaImageRefused(t, image, err)
		})
	}
}

func TestOpenQuotaImageRefusesWritableAncestor(t *testing.T) {
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), 0, nil)
	fixture := newQuotaImageFixture(t, data, data)
	requireQuotaFixture(t, os.Chmod(filepath.Dir(fixture.root), 0o770))
	image, err := OpenQuotaImage(fixture.root, fixture.digest, int64(len(data)))
	assertQuotaImageRefused(t, image, err)
	ancestorFD, err := openQuotaFixtureRoot(filepath.Dir(fixture.root), 0)
	requireQuotaFixture(t, err)
	t.Cleanup(func() { _ = unix.Close(ancestorFD) })
	if trustedQuotaImageDirectory(ancestorFD, uint32(os.Geteuid()), false) {
		t.Fatal("group-writable ancestor admitted")
	}
}

func TestQuotaImageELFRequiresNativeStaticImage(t *testing.T) {
	native := quotaHelperArchitecture(runtime.GOARCH)
	foreignMachine, foreignClass, foreignData := native, native, native
	foreignMachine.machine = elf.EM_SPARC
	foreignClass.class ^= 3
	foreignData.data ^= 3
	for _, test := range []struct {
		name string
		data []byte
	}{
		{"inert script", []byte("#!/inert\n")},
		{"wrong machine", quotaELFFixture(t, foreignMachine, 0, nil)},
		{"wrong class", quotaELFFixture(t, foreignClass, 0, nil)},
		{"wrong byte order", quotaELFFixture(t, foreignData, 0, nil)},
		{"interpreter", quotaELFFixture(t, native, elf.PT_INTERP, nil)},
		{"needed library", quotaELFFixture(t, native, elf.PT_DYNAMIC, []elf.DynTag{elf.DT_NEEDED, elf.DT_NULL})},
		{"audit library", quotaELFFixture(t, native, elf.PT_DYNAMIC, []elf.DynTag{elf.DT_AUDIT, elf.DT_NULL})},
		{"unterminated dynamic table", quotaELFFixture(t, native, elf.PT_DYNAMIC, []elf.DynTag{elf.DT_RELA})},
	} {
		t.Run(test.name, func(t *testing.T) {
			image, err := newQuotaImageFixture(t, test.data, test.data).open(int64(len(test.data)))
			assertQuotaImageRefused(t, image, err)
		})
	}
}

func TestQuotaImageELFAcceptsStaticPIEWithoutSectionHeaders(t *testing.T) {
	data := quotaELFFixture(t, quotaHelperArchitecture(runtime.GOARCH), elf.PT_DYNAMIC, []elf.DynTag{elf.DT_RELA, elf.DT_NULL})
	image, err := newQuotaImageFixture(t, data, data).open(int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	requireQuotaFixture(t, image.Close())
}

type quotaImageFixture struct{ root, digest string }

func newQuotaImageFixture(t *testing.T, authenticated, contents []byte) quotaImageFixture {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("quota image admission requires a nonroot caller")
	}
	fixture := quotaImageFixture{root: filepath.Join(t.TempDir(), "pair"), digest: fmt.Sprintf("%x", sha256.Sum256(authenticated))}
	requireQuotaFixture(t, os.MkdirAll(fixture.directory(), 0o700))
	requireQuotaFixture(t, os.WriteFile(fixture.path(), contents, 0o500))
	return fixture
}

func (fixture quotaImageFixture) directory() string {
	return filepath.Join(fixture.root, fixture.digest)
}

func (fixture quotaImageFixture) path() string {
	return filepath.Join(fixture.directory(), quotaHelperImageName)
}

func (fixture quotaImageFixture) open(size int64) (*VerifiedExecutable, error) {
	// The descriptor-relative production checks run below this private anchor.
	// The enclosing test runner can place t.TempDir under world-writable /tmp.
	return openQuotaImage(fixture.root, fixture.digest, size, openQuotaFixtureRoot)
}

func openQuotaFixtureRoot(path string, _ uint32) (int, error) {
	return unix.Open(path, unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
}

func addQuotaImageLink(t *testing.T, fixture quotaImageFixture) {
	t.Helper()
	requireQuotaFixture(t, os.Link(fixture.path(), fixture.path()+".link"))
}

func replaceQuotaImageWithLink(t *testing.T, fixture quotaImageFixture) {
	t.Helper()
	destination := fixture.path() + ".real"
	requireQuotaFixture(t, os.Rename(fixture.path(), destination))
	requireQuotaFixture(t, os.Symlink(destination, fixture.path()))
}

func replaceQuotaDigestWithLink(t *testing.T, fixture quotaImageFixture) {
	t.Helper()
	destination := fixture.directory() + ".real"
	requireQuotaFixture(t, os.Rename(fixture.directory(), destination))
	requireQuotaFixture(t, os.Symlink(destination, fixture.directory()))
}

func assertQuotaImageRefused(t *testing.T, image *VerifiedExecutable, err error) {
	t.Helper()
	if image != nil {
		_ = image.Close()
		t.Fatal("untrusted image returned a retained handle")
	}
	if !fault.Is(err, fault.Trust) {
		t.Fatalf("refusal = %v, want trust fault", err)
	}
}

func requireQuotaFixture(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// quotaELFFixture encodes ELF metadata and zero bytes, never instructions.
// Production checks use program headers independently of section metadata.
func quotaELFFixture(t *testing.T, arch quotaELFArchitecture, extra elf.ProgType, tags []elf.DynTag) []byte {
	t.Helper()
	ident := [elf.EI_NIDENT]byte{0x7f, 'E', 'L', 'F', byte(arch.class), byte(arch.data), byte(elf.EV_CURRENT)}
	order := binary.ByteOrder(binary.LittleEndian)
	if arch.data == elf.ELFDATA2MSB {
		order = binary.BigEndian
	}
	var data bytes.Buffer
	if arch.class == elf.ELFCLASS32 {
		writeQuotaELF32(t, &data, order, ident, arch.machine, extra, tags)
	} else {
		writeQuotaELF64(t, &data, order, ident, arch.machine, extra, tags)
	}
	return data.Bytes()
}

func quotaELFFixtureLayout(extra elf.ProgType) (elf.Type, uint16) {
	if extra == 0 {
		return elf.ET_EXEC, 1
	}
	return elf.ET_DYN, 2
}

func writeQuotaELF32(t *testing.T, out io.Writer, order binary.ByteOrder, ident [elf.EI_NIDENT]byte, machine elf.Machine, extra elf.ProgType, tags []elf.DynTag) {
	t.Helper()
	const ehsize, phsize, base = 52, 32, 0x10000
	kind, count := quotaELFFixtureLayout(extra)
	end := uint32(ehsize + phsize*int(count))
	size := end + uint32(len(tags))*8 + 1
	headers := []elf.Prog32{{Type: uint32(elf.PT_LOAD), Vaddr: base, Filesz: size, Memsz: size, Flags: uint32(elf.PF_R | elf.PF_X)}}
	if extra != 0 {
		headers = append(headers, elf.Prog32{Type: uint32(extra), Off: end, Filesz: uint32(len(tags)) * 8})
	}
	requireQuotaFixture(t, binary.Write(out, order, elf.Header32{Ident: ident, Type: uint16(kind), Machine: uint16(machine), Version: uint32(elf.EV_CURRENT), Entry: base + size - 1, Phoff: ehsize, Ehsize: ehsize, Phentsize: phsize, Phnum: count}))
	requireQuotaFixture(t, binary.Write(out, order, headers))
	for _, tag := range tags {
		requireQuotaFixture(t, binary.Write(out, order, elf.Dyn32{Tag: int32(tag)}))
	}
	requireQuotaFixture(t, binary.Write(out, order, uint8(0)))
}

func writeQuotaELF64(t *testing.T, out io.Writer, order binary.ByteOrder, ident [elf.EI_NIDENT]byte, machine elf.Machine, extra elf.ProgType, tags []elf.DynTag) {
	t.Helper()
	const ehsize, phsize, base = 64, 56, 0x10000
	kind, count := quotaELFFixtureLayout(extra)
	end := uint64(ehsize + phsize*int(count))
	size := end + uint64(len(tags))*16 + 1
	headers := []elf.Prog64{{Type: uint32(elf.PT_LOAD), Vaddr: base, Filesz: size, Memsz: size, Flags: uint32(elf.PF_R | elf.PF_X)}}
	if extra != 0 {
		headers = append(headers, elf.Prog64{Type: uint32(extra), Off: end, Filesz: uint64(len(tags)) * 16})
	}
	requireQuotaFixture(t, binary.Write(out, order, elf.Header64{Ident: ident, Type: uint16(kind), Machine: uint16(machine), Version: uint32(elf.EV_CURRENT), Entry: base + size - 1, Phoff: ehsize, Ehsize: ehsize, Phentsize: phsize, Phnum: count}))
	requireQuotaFixture(t, binary.Write(out, order, headers))
	for _, tag := range tags {
		requireQuotaFixture(t, binary.Write(out, order, elf.Dyn64{Tag: int64(tag)}))
	}
	requireQuotaFixture(t, binary.Write(out, order, uint8(0)))
}
