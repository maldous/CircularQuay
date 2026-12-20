package policy

import (
	"testing"

	"github.com/maldous/CircularQuay/internal/model"
)

func TestNamedDPoPSenderConstraintValidation(t *testing.T) {
	valid := namedIdentityPolicy()
	valid.MCP.Authorities["workforce"] = withDPoP(valid.MCP.Authorities["workforce"])
	if err := Validate(valid); err != nil {
		t.Fatalf("valid DPoP policy rejected: %v", err)
	}
	for name, edit := range map[string]func(*model.SenderConstraint){
		"type":    func(c *model.SenderConstraint) { c.Type = "mtls" },
		"max age": func(c *model.SenderConstraint) { c.ProofMaxAgeSeconds = 0 },
		"skew":    func(c *model.SenderConstraint) { c.ClockSkewSeconds = 31 },
		"nonce":   func(c *model.SenderConstraint) { c.Nonce = "optional" },
		"replay":  func(c *model.SenderConstraint) { c.ReplayStore = "shared" },
	} {
		t.Run(name, func(t *testing.T) {
			p := namedIdentityPolicy()
			a := withDPoP(p.MCP.Authorities["workforce"])
			edit(a.SenderConstraint)
			p.MCP.Authorities["workforce"] = a
			if err := Validate(p); err == nil {
				t.Fatal("invalid DPoP policy accepted")
			}
		})
	}
}

func withDPoP(authority model.IdentityAuthority) model.IdentityAuthority {
	authority.SenderConstraint = &model.SenderConstraint{Type: "dpop", ProofMaxAgeSeconds: 60, ClockSkewSeconds: 5, Nonce: "required", ReplayStore: "local_persistent"}
	return authority
}
func TestDPoPClockSkewDefaultsToZero(t *testing.T) {
	p := namedIdentityPolicy()
	a := withDPoP(p.MCP.Authorities["workforce"])
	a.SenderConstraint.ClockSkewSeconds = 0
	p.MCP.Authorities["workforce"] = a
	if err := Validate(p); err != nil {
		t.Fatal(err)
	}
}
