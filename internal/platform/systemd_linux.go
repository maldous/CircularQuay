//go:build linux && !android

package platform

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

var errSystemdOutputTooLarge = errors.New("systemd credential output too large")

func applySystemd(ctx context.Context, target model.Target, data []byte) error {
	return applySystemdWithRunner(ctx, target, data, runSystemdCommand)
}

func applySystemdWithRunner(ctx context.Context, target model.Target, data []byte, run systemCommandRunner) error {
	name, err := systemdCredentialName(target.Path)
	if err != nil {
		return err
	}
	if run == nil {
		return fault.New(fault.Apply, "systemd credential encryption")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// The executable and every flag are fixed. name is a basename constrained to
	// the systemd credential alphabet; no shell or inherited environment exists.
	out := &boundedSystemdOutput{}
	if err := run(ctx, systemCommand{
		action: systemdEncrypt, credential: name, input: bytes.NewReader(data), output: out,
	}); err != nil {
		return fault.New(fault.Apply, "systemd credential encryption")
	}
	if out.buffer.Len() == 0 {
		return fault.New(fault.Apply, "empty systemd credential output")
	}
	return WriteProtected(target.Path, out.Bytes())
}

type boundedSystemdOutput struct{ buffer bytes.Buffer }

func (output *boundedSystemdOutput) Write(data []byte) (int, error) {
	if output.buffer.Len()+len(data) > MaxDocumentSize {
		return 0, errSystemdOutputTooLarge
	}
	return output.buffer.Write(data)
}

func (output *boundedSystemdOutput) Bytes() []byte { return output.buffer.Bytes() }

type systemdCredentialID string

func systemdCredentialName(path string) (systemdCredentialID, error) {
	if !filepath.IsAbs(path) {
		return "", fault.New(fault.Invalid, "absolute systemd credential path required")
	}
	name := systemdCredentialID(filepath.Base(path))
	if !validSystemdCredentialID(name) {
		return "", fault.New(fault.Invalid, "systemd credential name")
	}
	return name, nil
}

func validSystemdCredentialID(id systemdCredentialID) bool {
	name := string(id)
	if name == "." || name == ".." || name == "" || len(name) > 200 || strings.HasPrefix(name, "-") {
		return false
	}
	for _, character := range name {
		if !systemdCredentialRune(character) {
			return false
		}
	}
	return true
}

func systemdCredentialRune(character rune) bool {
	return character >= 'a' && character <= 'z' ||
		character >= 'A' && character <= 'Z' ||
		character >= '0' && character <= '9' ||
		strings.ContainsRune("._-", character)
}
