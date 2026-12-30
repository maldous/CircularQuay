//go:build linux

package quota

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/maldous/CircularQuay/internal/platform"
)

func TestQuotaPairAdmissionCallerRefusesUnavailableImage(t *testing.T) {
	checked := false
	pair := releasePair{CallerSize: 12, CallerDigest: quotaPairTestDigest([]byte("fixture data"))}
	matched := pair.matchesCallerWithOpen(func(path string) (*os.File, error) {
		if path != "/proc/self/exe" {
			t.Fatalf("caller identity checked %q", path)
		}
		checked = true
		return nil, os.ErrPermission
	})
	if !checked || matched {
		t.Fatal("failed caller identity check was skipped or admitted")
	}
}

func TestQuotaPairAdmissionCallerRefusesEmptyIdentity(t *testing.T) {
	if (releasePair{}).matchesCaller() {
		t.Fatal("an empty caller identity matched the running test fixture")
	}
}

func TestQuotaPairAdmissionRequiresTrustBeforeDescriptorIsolation(t *testing.T) {
	tests := []struct {
		name                 string
		trustError, admitErr error
		want                 []string
		wantAdmission        bool
	}{
		{name: "unsupported build", trustError: ErrUnsupported, want: []string{"trust"}},
		{name: "failed isolation", admitErr: os.ErrPermission, want: []string{"trust", "isolation"}},
		{name: "successful isolation", want: []string{"trust", "isolation"}, wantAdmission: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var calls []string
			prepared := prepareNative(ctx, func() (pairTrust, error) {
				calls = append(calls, "trust")
				return pairTrust{}, test.trustError
			}, func() (platform.NativeSocketAdmission, error) {
				calls = append(calls, "isolation")
				return platform.NativeSocketAdmission{}, test.admitErr
			})
			assertQuotaPairAdmissionCalls(t, calls, test.want)
			_, admitted := prepared.Value(admissionKey{}).(platform.NativeSocketAdmission)
			if admitted != test.wantAdmission {
				t.Fatalf("context admission = %t, want %t", admitted, test.wantAdmission)
			}
			cancel()
			if !errors.Is(prepared.Err(), context.Canceled) {
				t.Fatal("admission discarded caller cancellation")
			}
		})
	}
}

func TestQuotaPairAdmissionProductionRefusesMissingPrerequisites(t *testing.T) {
	ctx := context.Background()
	status, err := readPairedQuota(ctx, nil)
	assertQuotaPairAdmissionResult(t, status, err, Status{}, ErrUnsupported)
	if _, err := linkedPairTrust(); err != nil {
		if admitted := PrepareNative(ctx); admitted != ctx {
			t.Fatal("unlinked build changed the startup context")
		}
	}
}

func TestQuotaPairAdmissionRejectsMissingContextOrTrust(t *testing.T) {
	for _, test := range []struct {
		name string
		ctx  context.Context
		err  error
	}{
		{"missing admission", context.Background(), nil},
		{"missing build trust", quotaPairAdmissionTestContext(), ErrUnsupported},
	} {
		t.Run(test.name, func(t *testing.T) {
			ops := pairReadOperations{loadTrust: func() (pairTrust, error) { return pairTrust{}, test.err }}
			status, err := readPairedQuotaWithOperations(test.ctx, nil, ops)
			assertQuotaPairAdmissionResult(t, status, err, Status{}, ErrUnsupported)
		})
	}
}

type pairAdmissionSelectionCase struct {
	name         string
	selectionErr error
	wrongPermit  bool
	wrongCaller  bool
	want         []string
	wantErr      error
}

func TestQuotaPairAdmissionOrdersSignedSelectionAndCallerValidation(t *testing.T) {
	selectionError := errors.New("selection unavailable")
	tests := []pairAdmissionSelectionCase{
		{name: "selection unavailable", selectionErr: selectionError, want: []string{"selection"}, wantErr: selectionError},
		{name: "permit unavailable", wrongPermit: true, want: []string{"selection", "selection complete"}, wantErr: ErrUnsupported},
		{name: "incorrect caller", wrongCaller: true, want: []string{"selection", "caller", "selection complete"}, wantErr: ErrUnsupported},
		{name: "admitted", want: []string{"selection", "caller", "open", "exchange", "selection complete"}},
	}
	for _, test := range tests {
		t.Run(test.name, test.run)
	}
}

func (test pairAdmissionSelectionCase) run(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	pair := signQuotaPairTest(t, f.pair, f.publisher)
	auth := f.authorizationFor(pair)
	permit := signQuotaPairTest(t, auth, f.issuer)
	digest := quotaPairTestDigest(permit)
	if test.wrongPermit {
		permit = nil
	}
	var calls []string
	ctx := quotaPairAdmissionTestContext()
	directory := quotaPairAdmissionTestDirectory(t)
	image := quotaPairAdmissionTestImage(t)
	ops := pairAdmissionTestReadOperations(t, ctx, directory, image, &calls)
	ops.loadTrust = func() (pairTrust, error) { return f.trust, nil }
	ops.uid = func() int { return auth.UID }
	ops.now = func() time.Time { return time.Unix(quotaPairTestNow, 0) }
	ops.withSelection = func(_ string, use func([]byte, []byte, uint64, string) error) error {
		calls = append(calls, "selection")
		if test.selectionErr != nil {
			return test.selectionErr
		}
		err := use(pair, permit, auth.Revision, digest)
		calls = append(calls, "selection complete")
		return err
	}
	ops.matchesCaller = func(measured releasePair) bool {
		calls = append(calls, "caller")
		if measured != f.pair {
			t.Fatal("caller verification used a different signed pair")
		}
		return !test.wrongCaller
	}
	status, err := readPairedQuotaWithOperations(ctx, directory, ops)
	assertQuotaPairAdmissionCalls(t, calls, test.want)
	assertQuotaPairAdmissionResult(t, status, err, quotaPairAdmissionTestStatus(test.wantErr), test.wantErr)
}

type pairAdmissionFreshnessCase struct {
	name             string
	times            []int64
	openErr, readErr error
	want             []string
	wantErr          error
}

func TestQuotaPairAdmissionRechecksFreshnessAndClosesImage(t *testing.T) {
	exchangeError := errors.New("synthetic exchange failed")
	tests := []pairAdmissionFreshnessCase{
		{name: "open failed", openErr: os.ErrPermission, want: []string{"open"}, wantErr: ErrUnsupported},
		{name: "expired before exchange", times: []int64{0}, want: []string{"open", "clock"}, wantErr: ErrUnsupported},
		{name: "expired during exchange", times: []int64{-1, 0}, want: []string{"open", "clock", "exchange", "clock"}, wantErr: ErrUnsupported},
		{name: "exchange failed", times: []int64{-1, -1}, readErr: exchangeError, want: []string{"open", "clock", "exchange", "clock"}, wantErr: exchangeError},
		{name: "exchange complete", times: []int64{-1, -1}, want: []string{"open", "clock", "exchange", "clock"}},
	}
	for _, test := range tests {
		t.Run(test.name, test.run)
	}
}

func (test pairAdmissionFreshnessCase) run(t *testing.T) {
	f := newQuotaPairTestFixture(t)
	selection := quotaSelection{pair: f.pair, authorization: f.auth}
	ctx := quotaPairAdmissionTestContext()
	directory := quotaPairAdmissionTestDirectory(t)
	image := quotaPairAdmissionTestImage(t)
	var calls []string
	ops := pairAdmissionTestReadOperations(t, ctx, directory, image, &calls)
	ops.now = quotaPairAdmissionTestClock(t, f.auth.Expires, test.times, &calls)
	openImage, readQuota := ops.openImage, ops.readQuota
	ops.openImage = func(root, digest string, size int64) (*platform.VerifiedExecutable, error) {
		if digest != f.pair.HelperDigest || size != f.pair.HelperSize {
			t.Fatal("helper identity differed from the admitted pair")
		}
		if test.openErr != nil {
			calls = append(calls, "open")
			return nil, test.openErr
		}
		return openImage(root, digest, size)
	}
	ops.readQuota = func(ctx context.Context, admission platform.NativeSocketAdmission, helper *platform.VerifiedExecutable, directory *os.File) (Status, error) {
		status, err := readQuota(ctx, admission, helper, directory)
		if test.readErr != nil {
			return Status{}, test.readErr
		}
		return status, err
	}
	status, err := selection.read(ctx, platform.NativeSocketAdmission{}, directory, f.trust.maxAge, ops)
	assertQuotaPairAdmissionCalls(t, calls, test.want)
	assertQuotaPairAdmissionResult(t, status, err, quotaPairAdmissionTestStatus(test.wantErr), test.wantErr)
	if test.openErr == nil && image.Close() == nil {
		t.Fatal("selection retained the opened helper image")
	}
}

func quotaPairAdmissionTestContext() context.Context {
	// The injected exchange never launches a process. The typed marker only
	// lets the test exercise the selection boundary after startup admission.
	return context.WithValue(context.Background(), admissionKey{}, platform.NativeSocketAdmission{})
}

func quotaPairAdmissionTestDirectory(t *testing.T) *os.File {
	t.Helper()
	directory, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = directory.Close() })
	return directory
}

func quotaPairAdmissionTestImage(t *testing.T) *platform.VerifiedExecutable {
	t.Helper()
	raw := []byte("inert helper image fixture")
	path := filepath.Join(t.TempDir(), "helper")
	if err := os.WriteFile(path, raw, 0o500); err != nil {
		t.Fatal(err)
	}
	image, err := platform.OpenVerifiedExecutable(path, quotaPairTestDigest(raw))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = image.Close() })
	return image
}

func pairAdmissionTestReadOperations(t *testing.T, ctx context.Context, directory *os.File, image *platform.VerifiedExecutable, calls *[]string) pairReadOperations {
	t.Helper()
	return pairReadOperations{
		openImage: func(string, string, int64) (*platform.VerifiedExecutable, error) {
			*calls = append(*calls, "open")
			return image, nil
		},
		readQuota: func(gotContext context.Context, _ platform.NativeSocketAdmission, helper *platform.VerifiedExecutable, gotDirectory *os.File) (Status, error) {
			*calls = append(*calls, "exchange")
			if gotContext != ctx || helper != image || gotDirectory != directory {
				t.Fatal("helper exchange did not receive the admitted inputs")
			}
			return quotaPairAdmissionTestStatus(nil), nil
		},
	}
}

func quotaPairAdmissionTestClock(t *testing.T, expires int64, times []int64, calls *[]string) func() time.Time {
	t.Helper()
	return func() time.Time {
		*calls = append(*calls, "clock")
		if len(times) == 0 {
			t.Fatal("authorization checked at an unexpected stage")
		}
		now := time.Unix(expires+times[0], 0)
		times = times[1:]
		return now
	}
}

func quotaPairAdmissionTestStatus(err error) Status {
	if err != nil {
		return Status{}
	}
	return Status{HardBytes: 16, UsedBytes: 4, HardInodes: 8, UsedInodes: 1, UserEnforced: true}
}

func assertQuotaPairAdmissionCalls(t *testing.T, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("quota admission calls = %v, want %v", got, want)
	}
}

func assertQuotaPairAdmissionResult(t *testing.T, status Status, err error, want Status, wantErr error) {
	t.Helper()
	if status != want || !errors.Is(err, wantErr) {
		t.Fatalf("quota admission result = %+v, %v, want %+v, %v", status, err, want, wantErr)
	}
}
