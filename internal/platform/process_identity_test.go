package platform

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestPinnedLaunchRejectsOverrideIdentityChangesBeforeLaunchInputs(t *testing.T) {
	work, generation := pinnedProcessIdentityFixture(t)
	for _, test := range []struct {
		name     string
		override []string
	}{
		{
			name:     "executable",
			override: []string{filepath.Join(work.Directory, "override-executable"), "--platform-helper", "status"},
		},
		{
			name:     "argument",
			override: []string{work.Command[0], "--platform-helper", "exit"},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			args, environment, directory, err := launchInputs(work, generation, test.override)
			if !fault.Is(err, fault.Trust) {
				t.Fatalf("pinned override error category = %v", err)
			}
			if args != nil || environment != nil || directory != "" {
				t.Fatal("pinned override prepared launch inputs")
			}
		})
	}
}

func TestPinnedLaunchVerifiesMatchingOverrideAndMCPCommand(t *testing.T) {
	work, generation := pinnedProcessIdentityFixture(t)
	assertPinnedLaunchAccepted(t, "matching local override", work, generation, append([]string(nil), work.Command...))
	assertPinnedLaunchAccepted(t, "nil MCP override", work, generation, nil)
	assertPinnedLaunchRejectsDigest(t, work, generation, append([]string(nil), work.Command...))
}

func assertPinnedLaunchAccepted(t *testing.T, name string, work model.Workload, generation model.Generation, override []string) {
	t.Helper()
	t.Run(name, func(t *testing.T) {
		args, environment, directory, err := launchInputs(work, generation, override)
		if err != nil {
			t.Fatalf("matching pinned command denied: %v", err)
		}
		if !reflect.DeepEqual(args, work.Command) || directory != work.Directory || len(environment) == 0 {
			t.Fatal("matching pinned command inputs changed")
		}
	})
}

func assertPinnedLaunchRejectsDigest(t *testing.T, work model.Workload, generation model.Generation, override []string) {
	t.Helper()
	t.Run("matching override with mismatched digest", func(t *testing.T) {
		candidate := work
		candidate.CommandSHA256 = "0000000000000000000000000000000000000000000000000000000000000000"
		args, environment, directory, err := launchInputs(candidate, generation, override)
		if !fault.Is(err, fault.Trust) || args != nil || environment != nil || directory != "" {
			t.Fatal("matching override bypassed executable verification")
		}
	})
}

func TestUnpinnedLocalOverrideRemainsPermitted(t *testing.T) {
	work, generation := pinnedProcessIdentityFixture(t)
	work.CommandSHA256 = ""
	override := []string{work.Command[0], "--platform-helper", "exit"}
	args, environment, directory, err := launchInputs(work, generation, override)
	if err != nil {
		t.Fatalf("unpinned local override denied: %v", err)
	}
	if !reflect.DeepEqual(args, override) || directory != work.Directory || len(environment) == 0 {
		t.Fatal("unpinned local override inputs changed")
	}
}

func TestPinnedLaunchWithMissingConfiguredCommandFailsClosed(t *testing.T) {
	work, generation := pinnedProcessIdentityFixture(t)
	work.Command = nil
	if _, environment, directory, err := launchInputs(work, generation, nil); !fault.Is(err, fault.Invalid) || environment != nil || directory != "" {
		t.Fatal("missing pinned command was accepted")
	}
	if _, environment, directory, err := launchInputs(work, generation, []string{work.CommandSHA256}); !fault.Is(err, fault.Trust) || environment != nil || directory != "" {
		t.Fatal("missing pinned command override was accepted")
	}
}

func TestWorkloadVerifiedLaunchKeepsPreparedInputs(t *testing.T) {
	t.Setenv("CQ_UNRELATED_TEST_ENV", "should not be inherited")
	work := inertWorkload(t)
	gen := model.Generation{Values: map[string]model.Value{"DEMO_VALUE": {Data: "synthetic"}}}
	wantEnv, err := Environment(work.Environment, gen)
	if err != nil {
		t.Fatal(err)
	}
	streams := workloadStreams{stdin: strings.NewReader("input"), stdout: &bytes.Buffer{}, stderr: &bytes.Buffer{}}
	reached := false
	code, err := runWithIOOperations(context.Background(), work, gen, append([]string(nil), work.Command...), streams, workloadRunOperations{
		prepare: launchInputs,
		run: func(cmd *exec.Cmd) error {
			reached = true
			assertWorkloadCommand(t, cmd, work, wantEnv, streams)
			return nil
		},
	})
	if !reached || code != 0 || err != nil {
		t.Fatalf("verified runner result = reached %t, code %d, error %v", reached, code, err)
	}
}

func assertWorkloadCommand(t *testing.T, cmd *exec.Cmd, work model.Workload, wantEnv []string, streams workloadStreams) {
	t.Helper()
	if !reflect.DeepEqual(cmd.Args, work.Command) || cmd.Dir != work.Directory {
		t.Fatal("verified runner changed the admitted arguments or working directory")
	}
	if !reflect.DeepEqual(cmd.Env, wantEnv) || cmd.Env == nil {
		t.Fatal("verified runner changed the clean environment")
	}
	if cmd.Stdin != streams.stdin || cmd.Stdout != streams.stdout || cmd.Stderr != streams.stderr || cmd.WaitDelay != pipeDrainWaitDelay {
		t.Fatal("verified runner changed streams or pipe-drain deadline")
	}
}

func TestWorkloadVerifiedLaunchKeepsUnpinnedOverride(t *testing.T) {
	work := inertWorkload(t)
	work.CommandSHA256 = ""
	override := []string{work.Command[0], "--local-override"}
	reached := false
	code, err := runWithIOOperations(context.Background(), work, model.Generation{}, override, workloadStreams{}, workloadRunOperations{
		prepare: launchInputs,
		run: func(cmd *exec.Cmd) error {
			reached = true
			if !reflect.DeepEqual(cmd.Args, override) {
				t.Fatal("verified runner discarded the unpinned local override")
			}
			return nil
		},
	})
	if !reached || code != 0 || err != nil {
		t.Fatalf("unpinned workload result = reached %t, code %d, error %v", reached, code, err)
	}
}

func TestWorkloadVerifiedLaunchRefusesPinOrExpiryAfterPreparation(t *testing.T) {
	for _, test := range []struct {
		name   string
		digest string
		expiry time.Time
		fault  fault.Kind
	}{
		{name: "digest mismatch", digest: strings.Repeat("0", sha256.Size*2), fault: fault.Trust},
		{name: "expired generation", expiry: time.Unix(1, 0), fault: fault.Expired},
	} {
		t.Run(test.name, func(t *testing.T) {
			work := inertWorkload(t)
			if test.digest != "" {
				work.CommandSHA256 = test.digest
			}
			gen := model.Generation{Values: map[string]model.Value{"DEMO_VALUE": {ExpiresAt: test.expiry}}}
			// Return prepared inputs to exercise the final boundary directly.
			code, err := runWithIOOperations(context.Background(), work, gen, nil, workloadStreams{}, workloadRunOperations{
				prepare: func(work model.Workload, _ model.Generation, _ []string) ([]string, []string, string, error) {
					return work.Command, []string{}, work.Directory, nil
				},
				run: func(*exec.Cmd) error {
					t.Fatal("denied workload reached the runner")
					return nil
				},
			})
			if code != 0 || !fault.Is(err, test.fault) {
				t.Fatalf("workload admission result = code %d, error %v", code, err)
			}
		})
	}
}

func TestWorkloadVerifiedLaunchReturnsCancellationOverRunError(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	work := inertWorkload(t)
	code, err := runWithIOOperations(ctx, work, model.Generation{}, nil, workloadStreams{}, workloadRunOperations{
		prepare: launchInputs,
		run: func(*exec.Cmd) error {
			cancel()
			return os.ErrPermission
		},
	})
	if code != 0 || !errors.Is(err, context.Canceled) {
		t.Fatalf("workload cancellation = code %d, error %v", code, err)
	}
}

func TestWorkloadRunResultBoundsErrorsAndPreservesExit(t *testing.T) {
	exit := &exec.ExitError{}
	if code, err := workloadRunResult(exit); code != exit.ExitCode() || err != nil {
		t.Fatalf("workload exit = code %d, error %v", code, err)
	}
	code, err := workloadRunResult(io.ErrUnexpectedEOF)
	if code != 0 {
		t.Fatalf("workload start failure = code %d", code)
	}
	completionFault(t, err, fault.Apply, "launch workload")
}

func inertWorkload(t *testing.T) model.Workload {
	t.Helper()
	const fixture = "inert workload fixture"
	directory := secureTempDir(t)
	name := "workload-fixture"
	if runtime.GOOS == "windows" {
		// Windows validates the path extension when constructing exec.Cmd.
		name += ".exe"
	}
	path := filepath.Join(directory, name)
	if err := WriteProtected(path, []byte(fixture)); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o700); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(fixture))
	return model.Workload{
		Command:       []string{path, "--example", "spaces and Unicode ✓"},
		CommandSHA256: hex.EncodeToString(digest[:]),
		Directory:     directory,
		Environment:   map[string]string{"APP_MODE": "test"},
	}
}

func TestBoundedExecutableDigestRejectsReaderOverrun(t *testing.T) {
	digest, exceeded, err := boundedExecutableDigest(strings.NewReader("four"), 3)
	if err != nil || !exceeded || len(digest) != sha256.Size {
		t.Fatal("bounded executable digest accepted an overrun")
	}
	expected := sha256.Sum256([]byte("four"))
	digest, exceeded, err = boundedExecutableDigest(strings.NewReader("four"), 4)
	if err != nil || exceeded || !bytesEqual(digest, expected[:]) {
		t.Fatal("bounded executable digest changed an in-bound reader")
	}
}

func pinnedProcessIdentityFixture(t *testing.T) (model.Workload, model.Generation) {
	t.Helper()
	executable, directory := protectedPlatformHelper(t)
	contents, err := os.ReadFile(executable)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(contents)
	return model.Workload{
		Command:       []string{executable, "--platform-helper", "status"},
		CommandSHA256: hex.EncodeToString(digest[:]),
		Directory:     directory,
	}, fixtureGeneration()
}
