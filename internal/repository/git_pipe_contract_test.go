package repository

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

const gitPipeHelper = "CQ_TEST_OWNED_GIT_PIPE"

func TestGitRunnerBoundsOpenOutputPipe(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
	defer cancel()
	err := runNativeGit(ctx, os.Args[0], []string{gitPipeHelper + "=parent"},
		[]string{"-test.run=^TestGitOutputPipeHelper$"}, io.Discard)
	if !errors.Is(err, exec.ErrWaitDelay) {
		t.Fatalf("open Git stdout pipe returned %v", err)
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
