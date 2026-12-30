package source

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

const providerPipeHelper = "CQ_TEST_OWNED_PROVIDER_PIPE"

func TestProviderRunnerBoundsOpenOutputPipe(t *testing.T) {
	path := os.Args[0]
	args := []string{"-test.run=^TestProviderOutputPipeHelper$"}
	env := []string{providerPipeHelper + "=parent"}
	for _, test := range []struct {
		name string
		run  func(context.Context) error
	}{
		{"SOPS", func(ctx context.Context) error {
			return executeSOPSCommand(ctx, sopsCommand{
				executable: path, arguments: args, environment: env, output: io.Discard,
			})
		}},
		{"vendor", func(ctx context.Context) error {
			return executeVendorCommand(ctx, vendorInvocation{
				executable: path, arguments: args, environment: env, output: io.Discard,
			})
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
			defer cancel()
			if err := test.run(ctx); !errors.Is(err, exec.ErrWaitDelay) {
				t.Fatalf("open provider stdout pipe returned %v", err)
			}
		})
	}
}

func TestProviderOutputPipeHelper(t *testing.T) {
	switch os.Getenv(providerPipeHelper) {
	case "writer":
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := io.WriteString(os.Stdout, "owned\n"); err != nil {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
	case "parent":
		child := exec.Command(os.Args[0], "-test.run=^TestProviderOutputPipeHelper$")
		child.Env = []string{providerPipeHelper + "=writer"}
		child.Stdout = os.Stdout
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		if err := child.Process.Release(); err != nil {
			t.Fatal(err)
		}
	}
}
