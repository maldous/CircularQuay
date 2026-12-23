//go:build windows

package platform

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestOwnedNativeWindowsPathRefusals(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "private")
	if err := EnsurePrivateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	// A real volume root is an empty component list, not a relative path.
	volume := filepath.VolumeName(directory)
	if volume == "" || !resolvedPathIsOriginal(volume+string(filepath.Separator)) {
		t.Fatal("native volume root was not recognized")
	}
	if resolvedPathIsOriginal("relative") || resolvedPathIsOriginal(filepath.Join(directory, "invalid\x00name")) {
		t.Fatal("invalid native path spelling was admitted")
	}
	if securityDescriptorSecure(filepath.Join(directory, "missing"), currentTokenSID(t), true, false) {
		t.Fatal("missing native file was reported to have a secure descriptor")
	}
}

func TestOwnedNativeWindowsReplaceAndGrantRefusalsKeepOriginal(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "private")
	if err := EnsurePrivateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "target")
	old := []byte("SYNTHETIC_OWNED_FILE")
	if err := WriteProtected(path, old); err != nil {
		t.Fatal(err)
	}
	beforeACL := fileDACLText(t, path)
	bad := filepath.Join(directory, "invalid\x00name")
	for _, pair := range [][2]string{{bad, path}, {path, bad}} {
		if err := replaceFile(pair[0], pair[1]); err == nil {
			t.Fatal("native replace accepted invalid UTF-16 input")
		}
	}
	// An invalid SDDL principal cannot be applied to this owned file.
	if err := grant(path, "S-1-5-80-not-a-sid", ""); err == nil {
		t.Fatal("native grant accepted malformed SID input")
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, old) || fileDACLText(t, path) != beforeACL {
		t.Fatal("invalid native path or grant modified the owned file")
	}
}

func TestOwnedNativeWindowsDescriptorRefusal(t *testing.T) {
	user := currentTokenSID(t)
	// A valid security descriptor containing an owner but no DACL cannot
	// establish protected access. It exists only in memory.
	noDACL, err := windows.SecurityDescriptorFromString("O:" + user.String())
	if err != nil {
		t.Fatal(err)
	}
	if descriptorSecure(noDACL, user, true, false) {
		t.Fatal("descriptor without a DACL was treated as private")
	}
}

func TestOwnedNativeWindowsNonwritingACEs(t *testing.T) {
	user := currentTokenSID(t)
	for _, test := range []struct {
		name string
		aces string
	}{
		{"deny", "(D;;FR;;;WD)"},
		{"inherit-only", "(A;OICIIO;FA;;;WD)"},
	} {
		t.Run(test.name, func(t *testing.T) {
			assertOwnedNonwritingACE(t, user, test.aces)
		})
	}
}

func assertOwnedNonwritingACE(t *testing.T, user *windows.SID, aces string) {
	t.Helper()
	sd := testSecurityDescriptor(t, user.String(), aces)
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 1 {
		t.Fatal("synthetic native descriptor did not retain exactly one ACE", err)
	}
	if !allowedACE(acl, 0, user, true, false) {
		t.Fatal("non-writing effective ACE was refused")
	}
	if allowedACE(acl, uint32(acl.AceCount), user, true, false) {
		t.Fatal("native ACL lookup outside its actual entry count was accepted")
	}
}
