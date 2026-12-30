//go:build linux

package quota

import (
	"context"
	"errors"
	"net"
	"os"
	"slices"
	"testing"

	"github.com/maldous/CircularQuay/internal/platform"
	"golang.org/x/sys/unix"
)

func TestHelperCallerRequiresBothGroupAndFetchIdentity(t *testing.T) {
	want := ValidateFetchIdentity()
	if os.Getgid() == 0 || os.Getgid() != os.Getegid() {
		want = ErrPrivileged
	}
	if got := validateHelperCaller(); !errors.Is(got, want) {
		t.Fatalf("helper caller admission = %v, want %v", got, want)
	}
}

func TestHelperLifecycleCanceledBeforeAdmission(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	status, err := readNativeHelperQuota(ctx, platform.NativeSocketAdmission{}, nil, nil)
	assertHelperLifecycleResult(t, status, err, Status{}, context.Canceled)
}

func TestHelperLifecycleRefusesIdentityBeforeConnecting(t *testing.T) {
	operations := helperLifecycleOperations{
		validate: func() error { return ErrPrivileged },
		connect: func() (*net.UnixConn, *os.File, unix.Ucred, error) {
			t.Fatal("refused helper identity reached connection setup")
			return nil, nil, unix.Ucred{}, nil
		},
	}
	status, err := readNativeHelperQuotaWithOperations(t.Context(), platform.NativeSocketAdmission{}, nil, nil, operations)
	assertHelperLifecycleResult(t, status, err, Status{}, ErrPrivileged)
}

func TestHelperLifecycleConnectionFailureIsBounded(t *testing.T) {
	operations := helperLifecycleOperations{
		validate: func() error { return nil },
		connect: func() (*net.UnixConn, *os.File, unix.Ucred, error) {
			return nil, nil, unix.Ucred{}, errors.New("synthetic connection error")
		},
	}
	status, err := readNativeHelperQuotaWithOperations(t.Context(), platform.NativeSocketAdmission{}, nil, nil, operations)
	assertHelperLifecycleResult(t, status, err, Status{}, ErrUnsupported)
}

func TestHelperLifecycleCallerGroupsGateIdentity(t *testing.T) {
	for _, groups := range [][2]int{{0, 0}, {1000, 1001}} {
		err := validateHelperCallerWithGroups(groups[0], groups[1], func() error {
			t.Fatal("refused helper group reached identity check")
			return nil
		})
		if err != ErrPrivileged {
			t.Fatalf("group refusal = %v", err)
		}
	}
	for _, identity := range []error{nil, ErrPrivileged} {
		if err := validateHelperCallerWithGroups(1000, 1000, func() error { return identity }); err != identity {
			t.Fatalf("matching group lost identity result: %v", err)
		}
	}
}

type helperLifecycleCase struct {
	name             string
	startErr         error
	exchangeErr      error
	waitErr          error
	cancelAt         string
	closeChildEarly  bool
	malformed        bool
	wantErr          error
	wantAfterConnect []string
}

func TestHelperLifecycleReapsAndRetainsOnlyProvenCounters(t *testing.T) {
	failure := errors.New("synthetic helper failure")
	exchanged := []string{"start", "exchange", "wait"}
	for _, test := range []helperLifecycleCase{
		{name: "proven counters", wantAfterConnect: exchanged},
		{name: "startup failure", startErr: failure, wantErr: ErrUnsupported, wantAfterConnect: []string{"start"}},
		{name: "canceled startup", startErr: failure, cancelAt: "start", wantErr: context.Canceled, wantAfterConnect: []string{"start"}},
		{name: "socket close failure", closeChildEarly: true, wantErr: ErrUnsupported, wantAfterConnect: []string{"start", "wait"}},
		{name: "exchange failure", exchangeErr: failure, wantErr: ErrUnsupported, wantAfterConnect: exchanged},
		{name: "canceled exchange", exchangeErr: failure, cancelAt: "exchange", wantErr: context.Canceled, wantAfterConnect: exchanged},
		{name: "wait failure", waitErr: failure, wantErr: ErrUnsupported, wantAfterConnect: exchanged},
		{name: "canceled wait", cancelAt: "wait", wantErr: context.Canceled, wantAfterConnect: exchanged},
		{name: "malformed response", malformed: true, wantErr: errInvalidHelperFrame, wantAfterConnect: exchanged},
	} {
		t.Run(test.name, func(t *testing.T) { testHelperLifecycleExchange(t, test) })
	}
}

func testHelperLifecycleExchange(t *testing.T, test helperLifecycleCase) {
	t.Helper()
	caller, child, _, err := newHelperConnection()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = caller.Close()
		_ = child.Close()
	})
	dir, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dir.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	want := Status{HardBytes: 4096, UsedBytes: 1024, HardInodes: 32, UsedInodes: 3, UserEnforced: true}
	reply, err := encodeHelperResponse(want, nil)
	if err != nil {
		t.Fatal(err)
	}
	if test.malformed {
		reply = [helperResponseSize]byte{}
	}

	fixture := helperLifecycleFixture{
		t: t, test: test, cancel: cancel, caller: caller, child: child, directory: dir, reply: reply,
	}
	operations := helperLifecycleOperations{
		validate: func() error { return nil },
		connect:  fixture.connect,
		start:    fixture.start,
		exchange: fixture.exchange,
	}
	status, err := readNativeHelperQuotaWithOperations(ctx, platform.NativeSocketAdmission{}, nil, dir, operations)
	if test.wantErr != nil {
		want = Status{}
	}
	assertHelperLifecycleResult(t, status, err, want, test.wantErr)
	fixture.assertReleased()
}

const syntheticHelperPID = 584

type helperLifecycleFixture struct {
	t                *testing.T
	test             helperLifecycleCase
	cancel           context.CancelFunc
	caller           *net.UnixConn
	child, directory *os.File
	reply            [helperResponseSize]byte
	events           []string
}

func (fixture *helperLifecycleFixture) connect() (*net.UnixConn, *os.File, unix.Ucred, error) {
	return fixture.caller, fixture.child, unix.Ucred{Pid: 123, Uid: 1000, Gid: 1001}, nil
}

func (fixture *helperLifecycleFixture) start(_ *platform.VerifiedExecutable, lifetime context.Context, _ platform.NativeSocketAdmission, child *os.File) (int32, func() error, error) {
	fixture.record("start")
	if child != fixture.child {
		fixture.t.Fatal("runner received a different child socket")
	}
	if _, ok := lifetime.Deadline(); !ok {
		fixture.t.Fatal("runner context has no deadline")
	}
	if fixture.test.closeChildEarly {
		if err := child.Close(); err != nil {
			fixture.t.Fatal(err)
		}
	}
	if fixture.test.startErr != nil {
		return 0, nil, fixture.test.startErr
	}
	return syntheticHelperPID, func() error { return fixture.wait(lifetime) }, nil
}

func (fixture *helperLifecycleFixture) exchange(_ context.Context, caller *net.UnixConn, directory *os.File, peer unix.Ucred) ([helperResponseSize]byte, error) {
	fixture.record("exchange")
	if caller != fixture.caller || directory != fixture.directory {
		fixture.t.Fatal("exchange did not receive the selected caller socket and directory")
	}
	if peer != (unix.Ucred{Pid: syntheticHelperPID, Uid: 1000, Gid: 1001}) {
		fixture.t.Fatalf("exchange peer = %+v", peer)
	}
	if _, err := fixture.child.Stat(); !errors.Is(err, os.ErrClosed) {
		fixture.t.Fatalf("child socket remained open during exchange: %v", err)
	}
	return fixture.reply, fixture.test.exchangeErr
}

func (fixture *helperLifecycleFixture) wait(lifetime context.Context) error {
	fixture.record("wait")
	if fixture.test.closeChildEarly || fixture.test.exchangeErr != nil {
		if !errors.Is(lifetime.Err(), context.Canceled) {
			fixture.t.Fatal("helper was reaped before cancellation on failure")
		}
	}
	return fixture.test.waitErr
}

func (fixture *helperLifecycleFixture) record(event string) {
	fixture.events = append(fixture.events, event)
	if fixture.test.cancelAt == event {
		fixture.cancel()
	}
}

func (fixture *helperLifecycleFixture) assertReleased() {
	fixture.t.Helper()
	if !slices.Equal(fixture.events, fixture.test.wantAfterConnect) {
		fixture.t.Fatalf("lifecycle order = %v, want %v", fixture.events, fixture.test.wantAfterConnect)
	}
	if _, err := fixture.child.Stat(); !errors.Is(err, os.ErrClosed) {
		fixture.t.Fatalf("child socket remained open: %v", err)
	}
	if err := fixture.caller.Close(); !errors.Is(err, net.ErrClosed) {
		fixture.t.Fatalf("caller socket remained open: %v", err)
	}
	if _, err := fixture.directory.Stat(); err != nil {
		fixture.t.Fatalf("lifecycle closed the borrowed directory: %v", err)
	}
}

func assertHelperLifecycleResult(t *testing.T, status Status, err error, want Status, wantErr error) {
	t.Helper()
	if err != wantErr || status != want {
		t.Fatalf("helper status = %+v, %v; want %+v, %v", status, err, want, wantErr)
	}
}
