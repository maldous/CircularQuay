//go:build (!linux && !windows) || android

package platform

import (
	"context"
	"errors"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestNativeActivationUnsupportedPlatformRefusesSyntheticTarget(t *testing.T) {
	err := activateNative(context.Background(), model.Target{Activation: "restart", Service: "synthetic.service"})
	var refusal *fault.Error
	if !errors.As(err, &refusal) || refusal.Kind != fault.Unsupported || refusal.Operation != "native service activation on this platform" {
		t.Fatalf("unsupported activation did not refuse the synthetic target: %v", err)
	}
}
