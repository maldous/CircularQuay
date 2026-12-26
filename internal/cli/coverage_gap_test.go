package cli

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	cqmcp "github.com/maldous/CircularQuay/internal/mcp"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestDefaultMCPServeOperationsProvidesAllBoundaries(t *testing.T) {
	operations := defaultMCPServeOperations()
	if operations.construct == nil || operations.stdio == nil || operations.http == nil {
		t.Fatal("default MCP operations have a missing boundary")
	}
	service, err := cqmcp.New(model.Policy{
		Version: 1,
		Sources: map[string]model.Source{"fixture": {Type: "json", Path: "synthetic.json"}},
		Workloads: map[string]model.Workload{"demo": {
			Mode:     "offline",
			Bindings: []model.Binding{{Name: "VALUE", Source: "fixture", Field: "VALUE", AllowOffline: true}},
		}},
		MCP: model.MCP{Issuer: "https://issuer.example", Audience: "https://api.example/mcp", JWKSURL: "https://issuer.example/keys"},
	}, backend{}, cqmcp.Options{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := operations.stdio(ctx, service); !errors.Is(err, context.Canceled) {
		t.Fatalf("factory stdio cancellation error = %v", err)
	}

}

func TestRepositorySourceCandidateRejectsEscape(t *testing.T) {
	_, err := repositorySourceCandidate(filepath.Join(t.TempDir(), "release"), "../escape")
	if !fault.Is(err, fault.Trust) {
		t.Fatalf("repository escape error = %v", err)
	}
}

func TestReadWithPolicyRejectsInvalidSelectionAndSource(t *testing.T) {
	config := model.Policy{Workloads: map[string]model.Workload{
		"demo": {Bindings: []model.Binding{{Name: "VALUE", Source: "missing"}}},
	}}
	for name, id := range map[string]string{"selection": "absent", "source": "demo"} {
		t.Run(name, func(t *testing.T) {
			_, err := (backend{}).readWithPolicy(context.Background(), config, id, "VALUE")
			if !fault.Is(err, fault.Invalid) {
				t.Fatalf("read with policy error = %v", err)
			}
		})
	}
}

func TestRunWithPolicyRejectsMissingSource(t *testing.T) {
	_, err := (backend{}).runWithPolicy(context.Background(), model.Policy{}, model.Workload{Bindings: []model.Binding{{Source: "missing"}}}, "demo")
	if !fault.Is(err, fault.Invalid) {
		t.Fatalf("run with policy error = %v", err)
	}
}

func TestReauthorizeReadScopePreservesSelectionRefusal(t *testing.T) {
	err := reauthorizeReadScope(model.Policy{}, "missing", "VALUE", [32]byte{})
	if !fault.Is(err, fault.Invalid) {
		t.Fatalf("reauthorize selection error = %v", err)
	}
}
