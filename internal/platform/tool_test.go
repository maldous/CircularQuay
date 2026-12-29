package platform

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
)

// These tests inspect the prepared command only. The fixture is inert data.
func inertTool(t *testing.T) ToolInvocation {
	t.Helper()
	work := inertWorkload(t)
	return ToolInvocation{
		Path: work.Command[0], SHA256: work.CommandSHA256, Args: work.Command[1:],
		Dir: work.Directory, Env: []string{}, WaitDelay: time.Second,
	}
}

func TestVerifiedToolFreezesInputsBeforeSelection(t *testing.T) {
	for _, env := range [][]string{{}, {"LABEL=original"}} {
		spec := inertTool(t)
		spec.Env = env
		wantArgs := append([]string{spec.Path}, spec.Args...)
		wantEnv := slices.Clone(env)
		selected := false
		spec.ValidateSelected = func(reference string) error {
			assertSelectedTool(t, spec.Path, reference)
			selected = true
			spec.Args[0] = "changed"
			if len(spec.Env) > 0 {
				spec.Env[0] = "LABEL=changed"
			}
			return nil
		}
		err := runVerifiedTool(context.Background(), spec, func(cmd *exec.Cmd) error {
			if !selected || !slices.Equal(cmd.Args, wantArgs) || cmd.Env == nil || !slices.Equal(cmd.Env, wantEnv) {
				t.Fatal("selection changed authorized inputs or inherited the parent environment")
			}
			return os.ErrPermission
		})
		if !errors.Is(err, os.ErrPermission) {
			t.Fatalf("runner error lost: %v", err)
		}
	}
}

func assertSelectedTool(t *testing.T, path, reference string) {
	t.Helper()
	want, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.Stat(reference)
	if err != nil || !os.SameFile(want, got) {
		t.Fatal("caller did not receive the selected file")
	}
}

func TestVerifiedToolSelectionOrder(t *testing.T) {
	spec := inertTool(t)
	spec.SHA256 = "invalid"
	denied := errors.New("synthetic selection denied")
	calls := 0
	spec.ValidateSelected = func(string) error {
		calls++
		return denied
	}
	refuse := func(*exec.Cmd) error {
		t.Fatal("refused tool reached the runner")
		return nil
	}
	missing := spec
	missing.Path = ""
	if err := runVerifiedTool(context.Background(), missing, refuse); !fault.Is(err, fault.Trust) || calls != 0 {
		t.Fatal("selection preceded protected file admission")
	}
	if err := runVerifiedTool(context.Background(), spec, refuse); !errors.Is(err, denied) || calls != 1 {
		t.Fatal("selection refusal was lost or bypassed")
	}
	spec.ValidateSelected = func(string) error { return nil }
	if err := runVerifiedTool(context.Background(), spec, refuse); !fault.Is(err, fault.Trust) {
		t.Fatal("selection acceptance bypassed the digest requirement")
	}
}

func TestVerifiedToolCancellationDuringSelection(t *testing.T) {
	spec := inertTool(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	spec.ValidateSelected = func(string) error {
		calls++
		cancel()
		return nil
	}
	for i := 0; i < 2; i++ {
		err := runVerifiedTool(ctx, spec, func(*exec.Cmd) error {
			t.Fatal("cancelled tool reached runner")
			return nil
		})
		if !errors.Is(err, context.Canceled) || calls != 1 {
			t.Fatal("cancellation failed to stop admission")
		}
	}
}

func TestVerifiedToolRejectsIncompleteInvocation(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*ToolInvocation)
	}{
		{"implicit environment", func(s *ToolInvocation) { s.Env = nil }},
		{"unbounded wait", func(s *ToolInvocation) { s.WaitDelay = 0 }},
		{"argument", func(s *ToolInvocation) { s.Args = []string{"value\x00"} }},
		{"environment", func(s *ToolInvocation) { s.Env = []string{"LABEL=\x00"} }},
		{"directory", func(s *ToolInvocation) { s.Dir += "\x00" }},
	} {
		t.Run(test.name, func(t *testing.T) {
			spec := inertTool(t)
			test.change(&spec)
			err := runVerifiedTool(context.Background(), spec, func(*exec.Cmd) error {
				t.Fatal("invalid tool reached the runner")
				return nil
			})
			if !fault.Is(err, fault.Invalid) {
				t.Fatalf("invalid invocation result = %v", err)
			}
		})
	}
	if err := runVerifiedTool(context.Background(), inertTool(t), nil); !fault.Is(err, fault.Invalid) {
		t.Fatal("nil tool runner was accepted")
	}
}
