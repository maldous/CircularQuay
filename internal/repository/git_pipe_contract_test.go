package repository

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/platform"
)

const gitPipeHelper = "CQ_TEST_OWNED_GIT_PIPE"

func TestGitRunnerBoundsOpenOutputPipe(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
	defer cancel()
	var processErr error
	operations := gitRuntime{
		find:  func(string) (string, error) { return filepath.Abs(os.Args[0]) },
		quota: func(string) error { return nil },
		run: func(ctx context.Context, invocation platform.ToolInvocation) error {
			processErr = platform.RunVerifiedTool(ctx, invocation)
			return processErr
		},
	}
	data, err := executeGitWithRuntime(ctx, []string{gitPipeHelper + "=parent"}, 4096, operations, "-test.run=^TestGitOutputPipeHelper$")
	if !errors.Is(processErr, exec.ErrWaitDelay) || !fault.Is(err, fault.Unavailable) || data != nil {
		t.Fatalf("open Git stdout pipe returned %q, %v, process error %v", data, err, processErr)
	}
}

func TestGitOutputPipeHelper(t *testing.T) {
	switch os.Getenv(gitPipeHelper) {
	case "writer":
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := io.WriteString(os.Stdout, "owned\n"); err != nil {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
	case "parent":
		child := exec.Command(os.Args[0], "-test.run=^TestGitOutputPipeHelper$")
		child.Env = []string{gitPipeHelper + "=writer"}
		child.Stdout = os.Stdout
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		if err := child.Process.Release(); err != nil {
			t.Fatal(err)
		}
	}
}
