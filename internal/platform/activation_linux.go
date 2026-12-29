//go:build linux && !android

package platform

import (
	"bytes"
	"context"
	"io"
	"os/exec"
	"strings"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func activateNative(ctx context.Context, target model.Target) error {
	return activateNativeWithRunner(ctx, target, runSystemdCommand)
}

type systemCommand struct {
	action     systemdAction
	service    systemdServiceName
	credential systemdCredentialID
	input      *bytes.Reader
	output     *boundedSystemdOutput
}

type systemdServiceName string

type systemdAction uint8

const (
	systemdRestart systemdAction = iota + 1
	systemdReload
	systemdEncrypt
)

type systemCommandRunner func(context.Context, systemCommand) error

const systemdWaitDelay = time.Second

func activateNativeWithRunner(ctx context.Context, target model.Target, run systemCommandRunner) error {
	service := systemdServiceName(target.Service)
	if !validSystemdServiceName(service) {
		return fault.New(fault.Invalid, "systemd service name required")
	}
	if target.Activation != "restart" && target.Activation != "reload" {
		return fault.New(fault.Invalid, "systemd activation")
	}
	if run == nil {
		return fault.New(fault.Apply, "systemd service activation")
	}
	action := systemdRestart
	if target.Activation == "reload" {
		action = systemdReload
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// No shell, inherited identity, password agent, or caller-controlled flags.
	if err := run(ctx, systemCommand{action: action, service: service}); err != nil {
		return fault.New(fault.Apply, "systemd service activation")
	}
	return nil
}

func validSystemdServiceName(service systemdServiceName) bool {
	name := string(service)
	return strings.HasSuffix(name, ".service") && validServiceName(name)
}

func runSystemdCommand(ctx context.Context, command systemCommand) error {
	cmd, err := systemdProcess(ctx, command)
	if err != nil {
		return err
	}
	return cmd.Run()
}

func systemdProcess(ctx context.Context, command systemCommand) (*exec.Cmd, error) {
	var cmd *exec.Cmd
	switch command.action {
	case systemdRestart, systemdReload:
		if !command.validActivation() {
			return nil, fault.New(fault.Invalid, "systemd activation command")
		}
		if command.action == systemdRestart {
			cmd = exec.CommandContext(ctx, "/usr/bin/systemctl", "--no-ask-password", "try-restart", "--", "")
		} else {
			cmd = exec.CommandContext(ctx, "/usr/bin/systemctl", "--no-ask-password", "reload", "--", "")
		}
		// Bind the one named unit after the fixed end-of-options marker.
		cmd.Args[len(cmd.Args)-1] = string(command.service)
		cmd.Stdout = io.Discard
	case systemdEncrypt:
		if !command.validEncryption() {
			return nil, fault.New(fault.Invalid, "systemd credential command")
		}
		cmd = exec.CommandContext(ctx, "/usr/bin/systemd-creds", "encrypt", "--name=", "-", "-")
		// Keep the credential ID within the fixed --name option.
		cmd.Args[2] += string(command.credential)
		cmd.Stdin, cmd.Stdout = command.input, command.output
	default:
		return nil, fault.New(fault.Invalid, "systemd command")
	}
	configureSystemdProcess(cmd)
	return cmd, nil
}

func (command systemCommand) validActivation() bool {
	return validSystemdServiceName(command.service) &&
		command.credential == "" && command.input == nil && command.output == nil
}

func (command systemCommand) validEncryption() bool {
	return validSystemdCredentialID(command.credential) &&
		command.service == "" && command.input != nil && command.output != nil
}

func configureSystemdProcess(cmd *exec.Cmd) {
	// Both fixed commands use non-file I/O writers, so os/exec starts copier
	// goroutines. Bound an exited child that leaves those pipes open.
	cmd.WaitDelay = systemdWaitDelay
	cmd.Env = []string{}
	cmd.Stderr = io.Discard
}
