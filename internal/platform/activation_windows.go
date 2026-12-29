//go:build windows

package platform

import (
	"context"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// windowsService isolates the SCM operations used by the restart state machine.
// Production receives the concrete manager service; tests use only synthetic state.
type windowsService interface {
	Query() (svc.Status, error)
	Control(svc.Cmd) (svc.Status, error)
	Start(...string) error
}

func activateNative(ctx context.Context, target model.Target) error {
	return activateNativeWith(ctx, target, mgr.Connect, (*mgr.Mgr).OpenService, (*mgr.Mgr).Disconnect, (*mgr.Service).Close, restartService[*mgr.Service])
}

func activateNativeWith[M any, S windowsService](ctx context.Context, target model.Target, connect func() (M, error), open func(M, string) (S, error), disconnect func(M) error, closeService func(S) error, restart func(context.Context, S) error) error {
	if target.Activation != "restart" {
		return fault.New(fault.Unsupported, "SCM reload is service specific")
	}
	m, err := connect()
	if err != nil {
		return fault.New(fault.Apply, "connect service manager")
	}
	defer disconnect(m)
	s, err := open(m, target.Service)
	if err != nil {
		return fault.New(fault.Apply, "open declared service")
	}
	defer closeService(s)
	return restart(ctx, s)
}

func restartService[S windowsService](ctx context.Context, service S) error {
	status, err := service.Query()
	if err != nil {
		return fault.New(fault.Apply, "query declared service")
	}
	if status.State != svc.Running {
		if status.State == svc.Stopped {
			return nil
		}
		return fault.New(fault.Apply, "service transition already pending")
	}
	if err := stopService(ctx, service); err != nil {
		return err
	}
	return startWhenStopped(ctx, service)
}

func stopService[S windowsService](ctx context.Context, service S) error {
	if ctx.Err() != nil {
		return fault.New(fault.Apply, "activation canceled")
	}
	if _, err := service.Control(svc.Stop); err != nil {
		return fault.New(fault.Apply, "stop declared service")
	}
	return nil
}

func startWhenStopped[S windowsService](ctx context.Context, service S) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	if err := waitForStopped(ctx, ticker, service); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return fault.New(fault.Apply, "activation canceled")
	}
	if err := service.Start(); err != nil {
		return fault.New(fault.Apply, "start declared service")
	}
	return nil
}

func waitForStopped[S windowsService](ctx context.Context, ticker *time.Ticker, service S) error {
	for {
		select {
		case <-ctx.Done():
			return fault.New(fault.Apply, "service stop timeout")
		case <-ticker.C:
			status, err := service.Query()
			if err != nil {
				return fault.New(fault.Apply, "query stopping service")
			}
			if status.State == svc.Stopped {
				return nil
			}
		}
	}
}
