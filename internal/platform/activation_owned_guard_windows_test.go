//go:build windows

package platform

import (
	"context"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

// The explicit unsupported guard returns before opening the service manager.
// No service is created, queried, restarted, or otherwise manipulated.
func TestOwnedWindowsActivationRefusesServiceSpecificReload(t *testing.T) {
	err := activateNative(context.Background(), model.Target{
		Service: "CQ_SYNTHETIC_NEVER_OPENED", Activation: "reload",
	})
	assertOwnedNativeWindowsFault(t, err, fault.Unsupported, "SCM reload is service specific")
}
