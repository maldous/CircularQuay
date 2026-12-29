//go:build !windows

package platform

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/maldous/CircularQuay/internal/model"
)

const pinnedArgumentScript = `#!/bin/sh
printf 'path=<%s> argc=<%s>\n' "$0" "$#"
for argument in "$@"; do
	printf 'arg=<%s>\n' "$argument"
done
IFS= read -r line
printf 'stdin=<%s>\n' "$line"
printf 'script stderr\n' >&2
exit 19
`

func TestPinnedScriptAliasPassesExactArgumentsAndStreams(t *testing.T) {
	const literal = "spaces ✓ $HOME ; * ' \" \\"
	const input = "  literal input \\  "
	work := pinnedArgumentScriptWorkload(t, 0o700, "", literal, "--end")
	var stdout, stderr bytes.Buffer
	code, err := RunWithIO(context.Background(), work, model.Generation{}, nil, strings.NewReader(input+"\n"), &stdout, &stderr)
	if err != nil || code != 19 {
		t.Fatalf("script exit = %d, %v; want exit 19", code, err)
	}
	want := "path=<" + work.Command[0] + "> argc=<3>\narg=<>\narg=<" + literal + ">\narg=<--end>\nstdin=<" + input + ">\n"
	if stdout.String() != want || stderr.String() != "script stderr\n" {
		t.Fatalf("script output = %q and stderr %q; want %q and script stderr", stdout.String(), stderr.String(), want)
	}
}

func TestPinnedScriptAliasRefusesNonexecutableTarget(t *testing.T) {
	work := pinnedArgumentScriptWorkload(t, 0o600)
	var stdout, stderr bytes.Buffer
	code, err := RunWithIO(context.Background(), work, model.Generation{}, nil, strings.NewReader("input\n"), &stdout, &stderr)
	if code != 0 || err == nil || stdout.Len() != 0 || stderr.Len() != 0 {
		t.Fatalf("nonexecutable script result = code %d, error %v, stdout %q, stderr %q", code, err, stdout.String(), stderr.String())
	}
}

func TestPinnedScriptAliasUsesAdmittedContentsAfterAliasChange(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("script identity acceptance runs on Linux and Darwin")
	}
	work := pinnedArgumentScriptWorkload(t, 0o700)
	work.Directory = secureTempDir(t)
	alias := work.Command[0]
	replacement := filepath.Join(filepath.Dir(alias), "other-script")
	if err := os.WriteFile(replacement, []byte("#!/bin/sh\nprintf 'different synthetic fixture\\n'\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	streams := workloadStreams{stdin: strings.NewReader("input\n"), stdout: &stdout, stderr: &stderr}
	code, err := runWithIOOperations(context.Background(), work, model.Generation{}, nil, streams, workloadRunOperations{
		prepare: launchInputs,
		run: func(cmd *exec.Cmd) error {
			if err := os.Remove(alias); err != nil {
				t.Fatal(err)
			}
			selectionSymlink(t, replacement, alias)
			return cmd.Run()
		},
	})
	want := "path=<" + alias + "> argc=<0>\nstdin=<input>\n"
	if code != 19 || err != nil || stdout.String() != want || stderr.String() != "script stderr\n" {
		t.Fatalf("admitted script result = code %d, error %v, stdout %q, stderr %q", code, err, stdout.String(), stderr.String())
	}
}

func pinnedArgumentScriptWorkload(t *testing.T, mode os.FileMode, args ...string) model.Workload {
	t.Helper()
	directory := secureTempDir(t)
	program := filepath.Join(directory, "program")
	contents := []byte(pinnedArgumentScript)
	if err := os.WriteFile(program, contents, mode); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(directory, "configured alias with spaces")
	selectionSymlink(t, program, alias)
	digest := sha256.Sum256(contents)
	return model.Workload{
		Command:       append([]string{alias}, args...),
		CommandSHA256: hex.EncodeToString(digest[:]),
		Directory:     directory,
	}
}
