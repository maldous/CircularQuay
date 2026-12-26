//go:build windows

package platform

import (
	"context"
	"errors"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
	"golang.org/x/sys/windows/svc"
)

type syntheticWindowsService struct {
	states     []svc.State
	queryErr   error
	controlErr error
	startErr   error
	controls   []svc.Cmd
	startCalls int
	queryCalls int
	onQuery    func()
}

type syntheticWindowsManager struct{}

func (s *syntheticWindowsService) Query() (svc.Status, error) {
	s.queryCalls++
	if s.onQuery != nil {
		s.onQuery()
	}
	if s.queryErr != nil {
		return svc.Status{}, s.queryErr
	}
	if len(s.states) == 0 {
		return svc.Status{State: svc.Stopped}, nil
	}
	state := s.states[0]
	if len(s.states) > 1 {
		s.states = s.states[1:]
	}
	return svc.Status{State: state}, nil
}

func TestWindowsStartAfterStopRefusesSyntheticQueryFailureAndCancellation(t *testing.T) {
	t.Run("query failure", func(t *testing.T) {
		service := &syntheticWindowsService{queryErr: errors.New("synthetic stopping query")}
		assertOwnedNativeWindowsFault(t, startWhenStopped(context.Background(), service), fault.Apply, "query stopping service")
		if service.startCalls != 0 {
			t.Fatalf("Start calls = %d, want 0", service.startCalls)
		}
	})
	t.Run("canceled after confirmed stop", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		service := &syntheticWindowsService{states: []svc.State{svc.Stopped}, onQuery: cancel}
		assertOwnedNativeWindowsFault(t, startWhenStopped(ctx, service), fault.Apply, "activation canceled")
		if service.startCalls != 0 {
			t.Fatalf("Start calls = %d, want 0", service.startCalls)
		}
	})
}

func (s *syntheticWindowsService) Control(command svc.Cmd) (svc.Status, error) {
	s.controls = append(s.controls, command)
	return svc.Status{}, s.controlErr
}

func (s *syntheticWindowsService) Start(...string) error {
	s.startCalls++
	return s.startErr
}

func TestWindowsActivationSetupUsesSyntheticDependenciesAndClosesInReverseOrder(t *testing.T) {
	tests := []struct {
		name      string
		connect   error
		open      error
		restart   error
		operation string
		calls     []string
	}{
		{name: "connect failure", connect: errors.New("synthetic connect"), operation: "connect service manager", calls: []string{"connect"}},
		{name: "open failure", open: errors.New("synthetic open"), operation: "open declared service", calls: []string{"connect", "open:synthetic", "disconnect"}},
		{name: "restart failure", restart: errors.New("synthetic restart"), operation: "synthetic restart", calls: []string{"connect", "open:synthetic", "restart", "close", "disconnect"}},
		{name: "success", calls: []string{"connect", "open:synthetic", "restart", "close", "disconnect"}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			calls := []string{}
			manager := &syntheticWindowsManager{}
			service := &syntheticWindowsService{}
			err := activateNativeWith(context.Background(), model.Target{Service: "synthetic", Activation: "restart"}, func() (*syntheticWindowsManager, error) {
				calls = append(calls, "connect")
				return manager, test.connect
			}, func(_ *syntheticWindowsManager, name string) (*syntheticWindowsService, error) {
				calls = append(calls, "open:"+name)
				return service, test.open
			}, func(*syntheticWindowsManager) error {
				calls = append(calls, "disconnect")
				return errors.New("ignored disconnect")
			}, func(*syntheticWindowsService) error {
				calls = append(calls, "close")
				return errors.New("ignored close")
			}, func(context.Context, *syntheticWindowsService) error {
				calls = append(calls, "restart")
				return test.restart
			})
			if test.operation == "" {
				if err != nil {
					t.Fatalf("activateNativeWith() = %v", err)
				}
			} else if test.restart != nil {
				if !errors.Is(err, test.restart) {
					t.Fatalf("activateNativeWith() = %v, want restart error", err)
				}
			} else {
				assertOwnedNativeWindowsFault(t, err, fault.Apply, test.operation)
			}
			if len(calls) != len(test.calls) {
				t.Fatalf("calls = %#v, want %#v", calls, test.calls)
			}
			for index, call := range test.calls {
				if calls[index] != call {
					t.Fatalf("calls = %#v, want %#v", calls, test.calls)
				}
			}
		})
	}
}

func TestWindowsRestartStateMachineUsesOnlySyntheticService(t *testing.T) {
	tests := []struct {
		name       string
		service    *syntheticWindowsService
		operation  string
		controls   []svc.Cmd
		startCalls int
	}{
		{name: "already stopped", service: &syntheticWindowsService{states: []svc.State{svc.Stopped}}},
		{name: "pending transition", service: &syntheticWindowsService{states: []svc.State{svc.StartPending}}, operation: "service transition already pending"},
		{name: "query failure", service: &syntheticWindowsService{queryErr: errors.New("synthetic query")}, operation: "query declared service"},
		{name: "stop failure", service: &syntheticWindowsService{states: []svc.State{svc.Running}, controlErr: errors.New("synthetic stop")}, operation: "stop declared service", controls: []svc.Cmd{svc.Stop}},
		{name: "restart after stop", service: &syntheticWindowsService{states: []svc.State{svc.Running, svc.Stopped}}, controls: []svc.Cmd{svc.Stop}, startCalls: 1},
		{name: "start failure", service: &syntheticWindowsService{states: []svc.State{svc.Running, svc.Stopped}, startErr: errors.New("synthetic start")}, operation: "start declared service", controls: []svc.Cmd{svc.Stop}, startCalls: 1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := restartService(context.Background(), test.service)
			if test.operation == "" {
				if err != nil {
					t.Fatalf("restartService() = %v", err)
				}
			} else {
				assertOwnedNativeWindowsFault(t, err, fault.Apply, test.operation)
			}
			if len(test.service.controls) != len(test.controls) {
				t.Fatalf("controls = %#v, want %#v", test.service.controls, test.controls)
			}
			for index, command := range test.controls {
				if test.service.controls[index] != command {
					t.Fatalf("controls = %#v, want %#v", test.service.controls, test.controls)
				}
			}
			if test.service.startCalls != test.startCalls {
				t.Fatalf("Start calls = %d, want %d", test.service.startCalls, test.startCalls)
			}
		})
	}
}
