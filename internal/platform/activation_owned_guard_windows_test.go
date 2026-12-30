//go:build windows

package platform

import (
	"context"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
	"golang.org/x/sys/windows/svc/mgr"
)

// The explicit unsupported guard returns before opening the service manager.
// No service is created, queried, restarted, or otherwise manipulated.
func TestOwnedWindowsActivationRefusesServiceSpecificReload(t *testing.T) {
	err := activateNative(context.Background(), model.Target{
		Service: "CQ_SYNTHETIC_NEVER_OPENED", Activation: "reload",
	})
	assertOwnedNativeWindowsFault(t, err, fault.Unsupported, "SCM reload is service specific")
}

// A zero Windows service handle refers to no service. Native calls on this
// deliberately invalid handle exercise refusal only, not manager discovery,
// creation, service status or any running service's transition.
func TestOwnedWindowsActivationRejectsInvalidServiceHandle(t *testing.T) {
	service := &mgr.Service{}
	ctx := context.Background()
	assertOwnedNativeWindowsFault(t, restartService(ctx, service), fault.Apply, "query declared service")
	assertOwnedNativeWindowsFault(t, stopService(ctx, service), fault.Apply, "stop declared service")
	assertOwnedNativeWindowsFault(t, startWhenStopped(ctx, service), fault.Apply, "query stopping service")
}

func TestOwnedWindowsActivationCancellationNeverRequiresServiceHandle(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var absent *mgr.Service
	assertOwnedNativeWindowsFault(t, stopService(ctx, absent), fault.Apply, "activation canceled")
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	assertOwnedNativeWindowsFault(t, waitForStopped(ctx, ticker, absent), fault.Apply, "service stop timeout")
}
