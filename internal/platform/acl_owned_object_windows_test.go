//go:build windows

package platform

import (
	"testing"

	"golang.org/x/sys/windows"
)

// A valid object-specific ACE is a native descriptor variant, not an ordinary
// allow/deny ACE. The checker must refuse it rather than interpreting its
// differently laid-out SID as an ordinary access rule. No ACL is installed.
func TestOwnedWindowsObjectSpecificACEIsNotOrdinaryAllow(t *testing.T) {
	user := currentTokenSID(t)
	sd := testSecurityDescriptor(t, user.String(), "(OA;;FR;00112233-4455-6677-8899-aabbccddeeff;;WD)")
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 1 {
		t.Fatal("object-specific descriptor did not retain its one native ACE", err)
	}
	var ace *windows.ACCESS_ALLOWED_ACE
	if err := windows.GetAce(acl, 0, &ace); err != nil || ace == nil || ace.Header.AceType != 0x05 /* ACCESS_ALLOWED_OBJECT_ACE_TYPE */ {
		t.Fatal("object-specific test input changed before qualification", err)
	}
	if allowedACE(acl, 0, user, true, false) {
		t.Fatal("object-specific ACE admitted as ordinary allow")
	}
}
