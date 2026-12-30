//go:build linux && !android

package platform

import (
	"bytes"
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestActivateNativeCommandContract(t *testing.T) {
	for _, test := range []struct {
		name, activation, verb, service string
	}{
		{name: "restart", activation: "restart", verb: "try-restart", service: "demo.service"},
		{name: "reload", activation: "reload", verb: "reload", service: "demo.service"},
		{name: "template instance", activation: "reload", verb: "reload", service: "demo@tenant-api.service"},
	} {
		t.Run(test.name, func(t *testing.T) {
			called, err := runActivationContract(t, test.activation, test.verb, test.service)
			if err != nil || !called {
				t.Fatalf("activateNativeWithRunner = %v, called %t", err, called)
			}
		})
	}
}

func runActivationContract(t *testing.T, activation, verb, service string) (bool, error) {
	t.Helper()
	called := false
	err := activateNativeWithRunner(context.Background(), model.Target{Service: service, Activation: activation}, func(ctx context.Context, command systemCommand) error {
		called = true
		assertSystemctlCommand(t, ctx, command, verb, service)
		return nil
	})
	return called, err
}

func assertSystemctlCommand(t *testing.T, ctx context.Context, command systemCommand, verb, service string) {
	t.Helper()
	process, err := systemdProcess(ctx, command)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"/usr/bin/systemctl", "--no-ask-password", verb, "--", service}
	if process.Path != want[0] || !reflect.DeepEqual(process.Args, want) || !reflect.DeepEqual(process.Env, []string{}) || process.Stdin != nil || process.WaitDelay != systemdWaitDelay {
		t.Fatalf("command = %#v", process)
	}
	if process.Stdout != io.Discard || process.Stderr != io.Discard {
		t.Fatal("activation must discard both output streams")
	}
	if _, ok := ctx.Deadline(); !ok {
		t.Fatal("missing deadline")
	}
}

func TestActivateNativeRejectsInvalidServiceBeforeRunner(t *testing.T) {
	for _, target := range []model.Target{
		{Service: "demo.socket", Activation: "restart"},
		{Service: "demo/path.service", Activation: "restart"},
		{Service: "demo.service", Activation: "none"},
	} {
		called := false
		err := activateNativeWithRunner(context.Background(), target, func(context.Context, systemCommand) error {
			called = true
			return nil
		})
		if !fault.Is(err, fault.Invalid) || called {
			t.Fatalf("invalid target = %#v, err %v, called %t", target, err, called)
		}
	}
}

func TestSystemdCommandRefusesInvalidActivationOperand(t *testing.T) {
	for _, action := range []systemdAction{systemdRestart, systemdReload} {
		for _, name := range []systemdServiceName{"", "demo.socket", "demo/path.service", "-demo.service", "*.service", systemdServiceName(strings.Repeat("x", 200) + ".service")} {
			assertInvalidSystemdCommand(t, systemCommand{action: action, service: name})
		}
		assertInvalidSystemdCommand(t, systemCommand{action: action, service: "demo.service", credential: "APP_SECRET"})
		assertInvalidSystemdCommand(t, systemCommand{action: action, service: "demo.service", input: bytes.NewReader(nil)})
		assertInvalidSystemdCommand(t, systemCommand{action: action, service: "demo.service", output: &boundedSystemdOutput{}})
	}
}

func TestActivateNativeMapsRunnerFailure(t *testing.T) {
	err := activateNativeWithRunner(context.Background(), model.Target{Service: "demo.service", Activation: "restart"}, func(context.Context, systemCommand) error { return errors.New("synthetic failure") })
	if !fault.Is(err, fault.Apply) {
		t.Fatalf("runner failure = %v", err)
	}
}

func TestActivateNativeDeadlineIsBounded(t *testing.T) {
	start := time.Now()
	err := activateNativeWithRunner(context.Background(), model.Target{Service: "demo.service", Activation: "restart"}, func(ctx context.Context, _ systemCommand) error {
		deadline, ok := ctx.Deadline()
		if !ok || deadline.Before(start.Add(29*time.Second)) || deadline.After(start.Add(31*time.Second)) {
			t.Fatalf("deadline = %v, ok %t", deadline, ok)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
