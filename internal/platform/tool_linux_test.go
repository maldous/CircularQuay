//go:build linux && !android

package platform

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
)

func TestVerifiedToolRetainsSelectionUntilRunnerReturns(t *testing.T) {
	spec := inertTool(t)
	var selected string
	spec.ValidateSelected = func(reference string) error {
		selected = reference
		return nil
	}
	var held *os.File
	err := runVerifiedTool(context.Background(), spec, func(cmd *exec.Cmd) error {
		if cmd.Path != "/proc/self/fd/3" || len(cmd.ExtraFiles) != 1 {
			t.Fatal("command lacks a unique installed image descriptor")
		}
		held = cmd.ExtraFiles[0]
		if selected != selectedToolReference(held, "") || !sameToolFile(held, spec.Path) {
			t.Fatal("runner did not receive the selected file")
		}
		return os.ErrPermission
	})
	if !errors.Is(err, os.ErrPermission) || held == nil {
		t.Fatalf("runner result = %v", err)
	}
	assertClosedTool(t, held, spec.Path)
}

func assertClosedTool(t *testing.T, held *os.File, path string) {
	t.Helper()
	if _, err := held.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("failed runner retained the selected image")
	}
	if cmd, err := retainedToolCommand(context.Background(), held, path); cmd != nil || !fault.Is(err, fault.Trust) {
		t.Fatal("closed image still admitted")
	}
}

func TestVerifiedToolRefusesChangedNameAfterSelection(t *testing.T) {
	for _, pinned := range []bool{false, true} {
		spec := inertTool(t)
		if !pinned {
			spec.SHA256 = ""
		}
		spec.ValidateSelected = func(string) error {
			return os.Rename(spec.Path, spec.Path+".moved")
		}
		err := runVerifiedTool(context.Background(), spec, func(*exec.Cmd) error {
			t.Fatal("changed name reached runner")
			return nil
		})
		if !fault.Is(err, fault.Trust) {
			t.Fatalf("changed name result = %v", err)
		}
	}
}
