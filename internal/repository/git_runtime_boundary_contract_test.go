package repository

import (
	"context"
	"errors"
	"io"
	"reflect"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/platform"
)

func TestGitRuntimeBoundaryContractEveryPrelaunchRefusalIsOrderedAndSanitized(t *testing.T) {
	for _, test := range []struct {
		stage     string
		kind      fault.Kind
		operation string
		steps     []string
	}{
		{"find", fault.Unsupported, "git_dependency", []string{"find"}},
		{"validate", fault.Trust, "git_dependency", []string{"find", "validate"}},
		{"quota", fault.Unsupported, "disk_quota_identity", []string{"find", "validate", "quota"}},
		{"run", fault.Unavailable, "git_command", []string{"find", "validate", "quota", "run"}},
	} {
		t.Run(test.stage, func(t *testing.T) {
			assertGitRuntimeRefusal(t, test.stage, test.kind, test.operation, test.steps)
		})
	}
}

func assertGitRuntimeRefusal(t *testing.T, stage string, kind fault.Kind, operation string, wanted []string) {
	t.Helper()
	steps := []string{}
	operations := syntheticGitRuntime(t, stage, &steps, "owned")
	data, err := executeGitWithRuntime(context.Background(), []string{"SYNTHETIC_BOUNDARY=1"}, 8, operations, "version")
	if data != nil || !fault.Is(err, kind) || err.Error() != failure(kind, operation).Error() {
		t.Fatalf("prelaunch refusal released data or upstream details: %q, %v", data, err)
	}
	if !reflect.DeepEqual(steps, wanted) {
		t.Fatalf("guard order = %v, want %v", steps, wanted)
	}
}

func TestGitRuntimeBoundaryContractOwnedWriterEnforcesExactBound(t *testing.T) {
	steps := []string{}
	operations := syntheticGitRuntime(t, "", &steps, "owned")
	data, err := executeGitWithRuntime(context.Background(), []string{"SYNTHETIC_BOUNDARY=1"}, 5, operations, "version")
	if err != nil || string(data) != "owned" {
		t.Fatalf("exact-bound synthetic output was refused: %q, %v", data, err)
	}
	steps = nil
	data, err = executeGitWithRuntime(context.Background(), []string{"SYNTHETIC_BOUNDARY=1"}, 4, operations, "version")
	if data != nil || !fault.Is(err, fault.Unavailable) {
		t.Fatalf("overflow published partial stdout: %q, %v", data, err)
	}
}

func syntheticGitRuntime(t *testing.T, fail string, steps *[]string, output string) gitRuntime {
	t.Helper()
	step := func(name string) error {
		*steps = append(*steps, name)
		if fail == name {
			return errors.New("PRIVATE_DATA")
		}
		return nil
	}
	const discovered = "synthetic-discovery-path"
	const selected = "synthetic-retained-executable"
	return gitRuntime{
		find: func(name string) (string, error) {
			if name != "git" {
				t.Fatal("lookup selected an undeclared program")
			}
			return discovered, step("find")
		},
		quota: func(program string) error {
			if program != selected {
				t.Fatal("quota guard checked the discovery path instead of the retained executable")
			}
			return step("quota")
		},
		run: func(ctx context.Context, invocation platform.ToolInvocation) error {
			assertSyntheticGitInvocation(t, ctx, invocation, discovered)
			return exerciseSyntheticGit(invocation, selected, output, step)
		},
	}
}

func exerciseSyntheticGit(invocation platform.ToolInvocation, selected, output string, step func(string) error) error {
	if err := step("validate"); err != nil {
		return fault.New(fault.Trust, "PRIVATE_DATA")
	}
	if err := invocation.ValidateSelected(selected); err != nil {
		return err
	}
	if err := step("run"); err != nil {
		return err
	}
	_, err := io.WriteString(invocation.Stdout, output)
	return err
}

func assertSyntheticGitInvocation(t *testing.T, ctx context.Context, invocation platform.ToolInvocation, discovered string) {
	t.Helper()
	if ctx.Err() != nil || invocation.Path != discovered || invocation.Dir != "" || invocation.SHA256 != "" {
		t.Fatal("fake runner received unexpected context, executable or directory")
	}
	if !reflect.DeepEqual(invocation.Env, []string{"SYNTHETIC_BOUNDARY=1"}) || !reflect.DeepEqual(invocation.Args, []string{"version"}) {
		t.Fatal("fake runner received unexpected environment or argv")
	}
	assertSyntheticGitIO(t, invocation)
}

func assertSyntheticGitIO(t *testing.T, invocation platform.ToolInvocation) {
	t.Helper()
	if invocation.Stdin != nil || invocation.Stdout == nil || invocation.Stderr != io.Discard || invocation.WaitDelay != time.Second {
		t.Fatal("fake runner received unexpected I/O or pipe timeout")
	}
}
