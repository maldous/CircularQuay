package configuration

import (
	"errors"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

// The master-plan helper owns its own size contract even when its normal
// caller has already decoded within the same document limit.
func TestMasterPlanOwnsMaximumCompositionSize(t *testing.T) {
	composition := &model.Composition{
		Conflicts: "reject",
		Includes:  []model.Include{localInclude(t, fragmentDocument(t))},
	}
	plan, err := masterPlan(composition, maximumFragmentBytes)
	if err != nil || len(plan.includes) != 1 {
		t.Fatal("exact master size limit refused a valid owned include plan")
	}
	plan, err = masterPlan(composition, maximumFragmentBytes+1)
	var refusal *fault.Error
	if !errors.As(err, &refusal) || refusal.Kind != fault.Invalid || refusal.Operation != "configuration_master_size" {
		t.Fatalf("over-limit helper did not return the safe master size refusal: %v", err)
	}
	if plan.includes != nil || plan.byID != nil || plan.index != nil {
		t.Fatal("over-limit plan released a partial include selection")
	}
}
