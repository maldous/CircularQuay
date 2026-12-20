package mcp

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/model"
	"github.com/modelcontextprotocol/go-sdk/auth"
)

func TestRequireAccessTokenSeparatesBearerAndDPoPAuthorities(t *testing.T) {
	config := model.MCP{Resource: "https://mcp.example.test/mcp", Authorities: map[string]model.IdentityAuthority{
		"bound": {SenderConstraint: &model.SenderConstraint{Type: "dpop", ProofMaxAgeSeconds: 60, Nonce: "required", ReplayStore: "local_persistent"}},
	}}
	verifier := func(_ context.Context, raw string, _ *http.Request) (*auth.TokenInfo, error) {
		if raw == "bearer" {
			return &auth.TokenInfo{Expiration: time.Now().Add(time.Minute), Extra: map[string]any{}}, nil
		}
		if raw == "bound" {
			return &auth.TokenInfo{Expiration: time.Now().Add(time.Minute), Extra: map[string]any{"dpop_required": true, "authority": "bound", "authority_fingerprint": "fingerprint", "confirmation_jkt": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}, nil
		}
		return nil, auth.ErrInvalidToken
	}
	handler := requireAccessToken(verifier, config, nil, "https://mcp.example.test/.well-known/oauth-protected-resource/mcp", nil)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	request := httptest.NewRequest(http.MethodPost, "https://mcp.example.test/mcp", nil)
	request.Header.Set("Authorization", "Bearer bearer")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("ordinary bearer authority denied: %d", response.Code)
	}
	request = httptest.NewRequest(http.MethodPost, "https://mcp.example.test/mcp", nil)
	request.Header.Set("Authorization", "Bearer bound")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized || response.Header().Get("WWW-Authenticate") == "" {
		t.Fatalf("bound token downgraded or unchallenged: %d %q", response.Code, response.Header().Get("WWW-Authenticate"))
	}
	request = httptest.NewRequest(http.MethodPost, "https://mcp.example.test/mcp", nil)
	request.Header.Add("Authorization", "Bearer bearer")
	request.Header.Add("Authorization", "Bearer bearer")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("duplicate authorization header accepted: %d", response.Code)
	}
}

func TestRequestTokenRejectsAmbiguousAndMalformedHeaders(t *testing.T) {
	for _, values := range [][]string{nil, {"Bearer"}, {"Bearer one two"}, {"Basic token"}, {"Bearer a", "Bearer b"}} {
		if _, _, ok := requestToken(values); ok {
			t.Fatalf("ambiguous header accepted: %#v", values)
		}
	}
}
