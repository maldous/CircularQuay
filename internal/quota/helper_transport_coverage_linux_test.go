//go:build linux

package quota

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestQuotaHelperTransportCoverageRefusesSetupFailures(t *testing.T) {
	for _, test := range []struct {
		name    string
		replace func(*helperSocketSetup, error)
	}{
		{"socket pair", func(setup *helperSocketSetup, failure error) {
			setup.socketpair = func(int, int, int) ([2]int, error) { return [2]int{}, failure }
		}},
		{"peer credentials", func(setup *helperSocketSetup, failure error) {
			setup.peerCredentials = func(int, int, int) (*unix.Ucred, error) { return nil, failure }
		}},
		{"pass credentials", func(setup *helperSocketSetup, failure error) {
			setup.setOption = func(int, int, int, int) error { return failure }
		}},
		{"file conversion", func(setup *helperSocketSetup, failure error) {
			setup.fileConn = func(*os.File) (*net.UnixConn, error) { return nil, failure }
		}},
	} {
		t.Run(test.name, func(t *testing.T) { assertHelperSocketSetupRefusal(t, test.replace) })
	}
}

func assertHelperSocketSetupRefusal(t *testing.T, replace func(*helperSocketSetup, error)) {
	t.Helper()
	pair := [2]int{-1, -1}
	setup := helperSocketSetup{
		socketpair: func(domain, kind, protocol int) ([2]int, error) {
			sockets, err := unix.Socketpair(domain, kind, protocol)
			if err == nil {
				pair = sockets
			}
			return sockets, err
		},
		peerCredentials: unix.GetsockoptUcred,
		setOption:       unix.SetsockoptInt,
		fileConn:        helperUnixConn,
	}
	failure := errors.New("synthetic socket setup failure")
	replace(&setup, failure)
	caller, child, peer, err := newHelperConnectionWithSetup(setup)
	if caller != nil {
		defer caller.Close()
	}
	if child != nil {
		defer child.Close()
	}
	if caller != nil || child != nil || peer != (unix.Ucred{}) || !errors.Is(err, failure) {
		t.Fatalf("failed setup returned a socket or lost its error: %v, %v, %v, %v", caller, child, peer, err)
	}
	assertHelperSocketPairClosed(t, pair)
}

func assertHelperSocketPairClosed(t *testing.T, pair [2]int) {
	t.Helper()
	for _, fd := range pair {
		if fd < 0 {
			continue
		}
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); !errors.Is(err, unix.EBADF) {
			_ = unix.Close(fd)
			t.Errorf("failed setup left its descriptor %d open: %v", fd, err)
		}
	}
}

func TestQuotaHelperTransportCoverageRejectsNonSocketFile(t *testing.T) {
	file := openTransportDirectory(t)
	connection, err := helperUnixConn(file)
	if connection != nil || err == nil {
		t.Fatalf("directory wrapped as a socket: %v, %v", connection, err)
	}
	if _, err := file.Stat(); err != nil {
		t.Fatalf("socket conversion closed the caller's directory: %v", err)
	}
}

func TestQuotaHelperTransportCoverageClosesNonUnixConversion(t *testing.T) {
	file := openTransportDirectory(t)
	converted, reader := net.Pipe()
	t.Cleanup(func() { _ = converted.Close() })
	t.Cleanup(func() { _ = reader.Close() })
	if err := reader.SetReadDeadline(time.Now().Add(helperExchangeTimeout)); err != nil {
		t.Fatal(err)
	}
	connection, err := helperUnixConnWithConversion(file, func(input *os.File) (net.Conn, error) {
		if input != file {
			t.Fatal("conversion received an unrelated file")
		}
		return converted, nil
	})
	if connection != nil || !errors.Is(err, errInvalidHelperFrame) {
		t.Fatalf("non-UNIX conversion returned %v, %v", connection, err)
	}
	var data [1]byte
	if n, err := reader.Read(data[:]); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("non-UNIX connection was left open: %d, %v", n, err)
	}
}

func TestQuotaHelperTransportCoverageRefusesUnavailableConnection(t *testing.T) {
	caller, _, peer := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	if err := caller.Close(); err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	assertTransportExchangeRefusal(t, canceled, caller, directory, peer, context.Canceled)

	shorter, stop := context.WithTimeout(context.Background(), helperExchangeTimeout-time.Second)
	defer stop()
	assertTransportExchangeRefusal(t, shorter, caller, directory, peer, net.ErrClosed)
}

func TestQuotaHelperTransportCoverageRefusesUnavailableDirectory(t *testing.T) {
	caller, _, peer := helperTransportFixture(t)
	ctx := context.Background()
	assertTransportExchangeRefusal(t, ctx, caller, nil, peer, errInvalidHelperFrame)

	directory := openTransportDirectory(t)
	if err := directory.Close(); err != nil {
		t.Fatal(err)
	}
	assertTransportExchangeRefusal(t, ctx, caller, directory, peer, os.ErrClosed)
}

func TestQuotaHelperTransportCoverageRefusesDirectoryHandleError(t *testing.T) {
	caller, _, _ := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	failure := errors.New("synthetic raw directory handle failure")
	err := sendHelperRequestWithHandle(caller, directory, func(input *os.File) (syscall.RawConn, error) {
		if input != directory {
			t.Fatal("handle acquisition selected an unrelated directory")
		}
		return nil, failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("directory handle failure returned %v", err)
	}
}

func TestQuotaHelperTransportCoverageChecksSendOutcome(t *testing.T) {
	controlSize := unix.CmsgSpace(4)
	failure := errors.New("synthetic send failure")
	for _, test := range []struct {
		name            string
		data, control   int
		sendError, want error
	}{
		{"complete", helperRequestSize, controlSize, nil, nil},
		{"short data", helperRequestSize - 1, controlSize, nil, errInvalidHelperFrame},
		{"short control", helperRequestSize, controlSize - 1, nil, errInvalidHelperFrame},
		{"failed send", 0, 0, failure, failure},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := validateHelperSend(test.data, test.control, controlSize, test.sendError); !errors.Is(err, test.want) {
				t.Fatalf("send outcome = %v, want %v", err, test.want)
			}
		})
	}
}

func assertTransportExchangeRefusal(t *testing.T, ctx context.Context, caller *net.UnixConn, directory *os.File, peer unix.Ucred, want error) {
	t.Helper()
	reply, err := exchangeHelperRequest(ctx, caller, directory, peer)
	if reply != ([helperResponseSize]byte{}) || !errors.Is(err, want) {
		t.Fatalf("exchange returned %x, %v, want an empty reply and %v", reply, err, want)
	}
}

func TestQuotaHelperTransportCoverageRejectsTruncatedControlRecord(t *testing.T) {
	record := unix.UnixCredentials(&unix.Ucred{})
	credential, err := helperPacketCredentials(record[:unix.CmsgLen(unix.SizeofUcred)-1])
	if credential != (unix.Ucred{}) || !errors.Is(err, errInvalidHelperFrame) {
		t.Fatalf("truncated control record returned %v, %v", credential, err)
	}
}

func TestQuotaHelperTransportCoverageRejectsAndClosesUnexpectedRight(t *testing.T) {
	caller, helper, _ := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	if err := sendHelperRequest(caller, directory); err != nil {
		t.Fatal(err)
	}
	control, fd := receivedQuotaTestRight(t, helper)
	credential, err := helperPacketCredentials(control)
	if credential != (unix.Ucred{}) || !errors.Is(err, errInvalidHelperFrame) {
		t.Errorf("unexpected right returned %v, %v", credential, err)
	}
	if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); !errors.Is(err, unix.EBADF) {
		_ = unix.Close(fd)
		t.Fatalf("received right remained open: %v", err)
	}
	if _, err := directory.Stat(); err != nil {
		t.Fatalf("refusal closed the original directory: %v", err)
	}
}

func receivedQuotaTestRight(t *testing.T, helper *net.UnixConn) ([]byte, int) {
	t.Helper()
	var data [helperRequestSize]byte
	control := make([]byte, unix.CmsgSpace(4))
	_, count, flags, _, err := helper.ReadMsgUnix(data[:], control)
	if err != nil {
		t.Fatal(err)
	}
	control = control[:count]
	messages, err := unix.ParseSocketControlMessage(control)
	if err != nil || len(messages) != 1 {
		t.Fatalf("invalid fixture descriptor message: %d, %v", len(messages), err)
	}
	descriptors, err := unix.ParseUnixRights(&messages[0])
	if err != nil || len(descriptors) != 1 || flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 {
		for _, fd := range descriptors {
			_ = unix.Close(fd)
		}
		t.Fatalf("invalid fixture descriptor: %d, flags %#x, %v", len(descriptors), flags, err)
	}
	return control, descriptors[0]
}
