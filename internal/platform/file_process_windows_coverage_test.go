//go:build windows

package platform

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"golang.org/x/sys/windows"
)

func TestGrantRefusesSyntheticTokenAndDACLErrors(t *testing.T) {
	t.Run("token", func(t *testing.T) {
		want := errors.New("synthetic token unavailable")
		if err := grantWith(`C:\synthetic`, "", "", func() (*windows.Tokenuser, error) { return nil, want }, nil); !errors.Is(err, want) {
			t.Fatalf("grant token error = %v", err)
		}
	})
	t.Run("dacl", func(t *testing.T) {
		sid, err := windows.StringToSid("S-1-5-18")
		if err != nil {
			t.Fatal(err)
		}
		want := errors.New("synthetic dacl unavailable")
		if err := grantWith(`C:\synthetic`, "", "", func() (*windows.Tokenuser, error) {
			return &windows.Tokenuser{User: windows.SIDAndAttributes{Sid: sid}}, nil
		}, func(*windows.SECURITY_DESCRIPTOR) (*windows.ACL, bool, error) {
			return nil, false, want
		}); !errors.Is(err, want) {
			t.Fatalf("grant DACL error = %v", err)
		}
	})
}

func TestNativeSecurityRefusesSyntheticTokenError(t *testing.T) {
	volume := filepath.VolumeName(t.TempDir())
	if volume == "" {
		t.Fatal("temporary directory has no Windows volume")
	}
	if checkNativeSecurityWith(volume+string(filepath.Separator), false, func() (*windows.Tokenuser, error) {
		return nil, errors.New("synthetic token unavailable")
	}) {
		t.Fatal("security check accepted unavailable token")
	}
}

func TestWorkingDirectoryRefusesSyntheticGetwdFailure(t *testing.T) {
	if _, err := workingDirectoryWith("", func() (string, error) { return "", errors.New("synthetic getwd failure") }); !fault.Is(err, fault.Trust) {
		t.Fatalf("working directory error category = %v", err)
	}
}

func TestTrustedLaunchDirectoryRefusesSyntheticResolutionFailure(t *testing.T) {
	if _, err := trustedLaunchDirectoryWith(t.TempDir(), func(string) (string, error) { return "", errors.New("synthetic resolution failure") }); !fault.Is(err, fault.Trust) {
		t.Fatalf("resolution error category = %v", err)
	}
}
