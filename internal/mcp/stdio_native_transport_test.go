package mcp

import (
	"context"
	"os"
	"os/exec"
	"testing"
	"time"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// An isolated test child owns the actual STDIN/STDOUT, unlike replacing the
// parent process descriptors. The real SDK connection must authorize status
// using the native local principal and close when its owned client closes.
func TestNativeStdioOwnedChild(t *testing.T) {
	if os.Getenv("CQ_OWNED_STDIO_TEST_CHILD") == "1" {
		runOwnedStdioChild(t)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, program, "-test.run=^TestNativeStdioOwnedChild$")
	command.Env = []string{"CQ_OWNED_STDIO_TEST_CHILD=1", "TMPDIR=" + os.TempDir(), "TEMP=" + os.TempDir(), "TMP=" + os.TempDir()}
	client, err := sdk.NewClient(&sdk.Implementation{Name: "owned-stdio", Version: "1"}, nil).Connect(ctx, &sdk.CommandTransport{Command: command}, nil)
	if err != nil {
		t.Fatal("native owned stdio connection failed", err)
	}
	defer client.Close()
	localTransportStatus(t, ctx, client)
	if err := client.Close(); err != nil {
		t.Fatal("native owned stdio closure failed", err)
	}
}

func runOwnedStdioChild(t *testing.T) {
	principal := localTransportPrincipal(t)
	config := testPolicy(t)
	config.Grants[0].Subject = principal.Subject
	backend := &fakeBackend{status: Status{State: "ready"}}
	service := makeService(t, config, backend, Options{})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := service.RunStdio(ctx); err != nil {
		t.Fatal("owned stdio run failed", err)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.statuses != 1 || backend.principal.Subject != principal.Subject {
		t.Fatal("owned stdio did not preserve native principal and exact call count")
	}
}
