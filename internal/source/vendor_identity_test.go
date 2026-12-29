package source

import (
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestBitwardenResponseIdentity(t *testing.T) {
	source := model.Source{Type: "bitwarden", Project: "synthetic-project", AuditVerified: true}
	binding := model.Binding{Resource: "synthetic-id", Field: "requested"}
	const fields = `"projectId":"synthetic-project","value":"{\"requested\":\"fixture\"}","revisionDate":"synthetic-revision"`
	for _, tc := range []struct {
		name, body string
		kind       fault.Kind
		operation  string
	}{
		{"invalid UTF-8", "{\"id\":\"synthetic-id\",\"note\":\"\xff\"," + fields + "}", fault.Trust, "vendor_response"},
		{"wrong identity before missing value", `{"id":"other","projectId":"synthetic-project"}`, fault.Denied, "vendor_resource"},
		{"wrong identity before malformed field", `{"id":"other","projectId":"synthetic-project","value":"not-json"}`, fault.Denied, "vendor_resource"},
		{"absent", `{` + fields + `}`, fault.Denied, "vendor_resource"},
		{"null", `{"id":null,` + fields + `}`, fault.Denied, "vendor_resource"},
		{"empty", `{"id":"",` + fields + `}`, fault.Denied, "vendor_resource"},
		{"same project different secret", `{"id":"other",` + fields + `}`, fault.Denied, "vendor_resource"},
		{"different case", `{"id":"Synthetic-id",` + fields + `}`, fault.Denied, "vendor_resource"},
		{"wrong type", `{"id":1,` + fields + `}`, fault.Trust, "vendor_response"},
		{"duplicate", `{"id":"other","id":"synthetic-id",` + fields + `}`, fault.Trust, "vendor_response"},
		{"escaped duplicate", `{"id":"synthetic-id","\u0069d":"synthetic-id",` + fields + `}`, fault.Trust, "vendor_response"},
		{"alias only", `{"ID":"synthetic-id",` + fields + `}`, fault.Trust, "vendor_response"},
		{"conflicting alias", `{"ID":"other","id":"synthetic-id",` + fields + `}`, fault.Trust, "vendor_response"},
		{"project duplicate", `{"id":"synthetic-id","projectId":"other",` + fields + `}`, fault.Trust, "vendor_response"},
		{"project alias", `{"id":"synthetic-id","ProjectID":"other",` + fields + `}`, fault.Trust, "vendor_response"},
		{"value duplicate", `{"id":"synthetic-id","value":"other",` + fields + `}`, fault.Trust, "vendor_response"},
		{"revision alias", `{"id":"synthetic-id","RevisionDate":"other",` + fields + `}`, fault.Trust, "vendor_response"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			value, err := parseVendorOutput(source, binding, []byte(tc.body))
			requireVendorContractFault(t, err, tc.kind, tc.operation)
			if value != (model.Value{}) {
				t.Fatal("refused response returned data or metadata")
			}
		})
	}
}

func TestVendorIdentityCompatibility(t *testing.T) {
	source := model.Source{Type: "bitwarden", Project: "synthetic-project", AuditVerified: true}
	binding := model.Binding{Resource: "synthetic-id", Field: "requested"}
	body := []byte(`{"organizationId":"org","id":"synthetic-id","projectId":"synthetic-project","key":"label","note":"","value":"{\"requested\":\"fixture\"}","revisionDate":"revision","extra":{"id":"ignored"}}`)
	value, err := parseVendorOutput(source, binding, body)
	if err != nil || value != (model.Value{Data: "fixture", Version: "revision", AuditVerified: true}) {
		t.Fatal("matching vendor envelope rejected or changed")
	}
	literal := []byte(`{"id":"synthetic-id","projectId":"synthetic-project","value":"literal"}`)
	value, err = parseVendorOutput(source, model.Binding{Resource: binding.Resource}, literal)
	if err != nil || value != (model.Value{Data: "literal", AuditVerified: true}) {
		t.Fatal("literal value without revision changed")
	}
	raw := `{"id":"other","ID":"unrelated"}`
	value, err = parseVendorOutput(model.Source{Type: "onepassword"}, model.Binding{}, []byte(raw))
	if err != nil || value != (model.Value{Data: raw}) {
		t.Fatal("1Password raw output changed")
	}
}
