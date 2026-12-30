//go:build linux

package quota

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestHelperTransportPassesOwnedDirectory(t *testing.T) {
	caller, helper, peer := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	reply, err := encodeHelperResponse(Status{
		HardBytes: 4096, UsedBytes: 512, HardInodes: 5, UsedInodes: 2, UserEnforced: true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A synthetic peer queues its reply. The socket then retains the caller's
	// request and descriptor for independent inspection.
	writeTransportReply(t, helper, reply[:], nil)
	finishTransportReply(t, helper)
	got, err := exchangeHelperRequest(context.Background(), caller, directory, peer)
	if err != nil || got != reply {
		t.Fatalf("reply = %x, %v", got, err)
	}
	assertHelperDirectory(t, helper, directory)
}

func TestHelperTransportRejectsInvalidReplyPacket(t *testing.T) {
	for _, name := range []string{"short", "oversized", "unexpected descriptor"} {
		t.Run(name, func(t *testing.T) {
			caller, helper, peer := helperTransportFixture(t)
			directory := openTransportDirectory(t)
			reply := make([]byte, helperResponseSize)
			var rights []byte
			switch name {
			case "short":
				reply = reply[:len(reply)-1]
			case "oversized":
				reply = append(reply, 0)
			case "unexpected descriptor":
				rights = unix.UnixRights(int(directory.Fd()))
			}
			writeTransportReply(t, helper, reply, rights)
			got, err := exchangeHelperRequest(context.Background(), caller, directory, peer)
			if got != ([helperResponseSize]byte{}) || !errors.Is(err, errInvalidHelperFrame) {
				t.Fatalf("reply = %x, %v", got, err)
			}
		})
	}
}

func TestHelperTransportRequiresPeerToFinishAfterReply(t *testing.T) {
	for _, name := range []string{"one reply", "extra packet", "empty extra packet"} {
		t.Run(name, func(t *testing.T) {
			checkTransportCompletion(t, name)
		})
	}
}

func checkTransportCompletion(t *testing.T, name string) {
	t.Helper()
	caller, helper, peer := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	reply, err := encodeHelperResponse(Status{UserEnforced: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	writeTransportReply(t, helper, reply[:], nil)
	switch name {
	case "extra packet":
		writeTransportReply(t, helper, []byte{1}, nil)
	case "empty extra packet":
		writeTransportReply(t, helper, nil, nil)
	}
	finishTransportReply(t, helper)
	got, err := exchangeHelperRequest(context.Background(), caller, directory, peer)
	if name == "one reply" {
		if err != nil || got != reply {
			t.Fatalf("reply = %x, %v", got, err)
		}
	} else if got != ([helperResponseSize]byte{}) || !errors.Is(err, errInvalidHelperFrame) {
		t.Fatalf("unexpected extra data result = %x, %v", got, err)
	}
}

func TestHelperTransportRequiresReplyFromSelectedProcess(t *testing.T) {
	caller, helper, peer := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	reply, err := encodeHelperResponse(Status{UserEnforced: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	writeTransportReply(t, helper, reply[:], nil)
	finishTransportReply(t, helper)
	peer.Pid++
	got, err := exchangeHelperRequest(context.Background(), caller, directory, peer)
	if got != ([helperResponseSize]byte{}) || !errors.Is(err, errInvalidHelperFrame) {
		t.Fatalf("wrong sender reply = %x, %v", got, err)
	}
}

func TestHelperTransportRefusesRegularFile(t *testing.T) {
	caller, _, _ := helperTransportFixture(t)
	file, err := os.CreateTemp(t.TempDir(), "regular")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	if err := sendHelperRequest(caller, file); !errors.Is(err, errInvalidHelperFrame) {
		t.Fatalf("regular file: %v", err)
	}
}

func TestHelperTransportCancelsWhileWaitingForReply(t *testing.T) {
	caller, helper, peer := helperTransportFixture(t)
	directory := openTransportDirectory(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := exchangeHelperRequest(ctx, caller, directory, peer)
		result <- err
	}()
	assertHelperDirectory(t, helper, directory)
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled exchange: %v", err)
		}
	case <-time.After(helperExchangeTimeout):
		t.Fatal("cancellation did not interrupt the reply read")
	}
}

func helperTransportFixture(t *testing.T) (*net.UnixConn, *net.UnixConn, unix.Ucred) {
	t.Helper()
	caller, childFile, peer, err := newHelperConnection()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { caller.Close() })
	defer childFile.Close()
	helper, err := helperUnixConn(childFile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { helper.Close() })
	if err := helper.SetDeadline(time.Now().Add(helperExchangeTimeout)); err != nil {
		t.Fatal(err)
	}
	return caller, helper, peer
}

func openTransportDirectory(t *testing.T) *os.File {
	t.Helper()
	directory, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { directory.Close() })
	return directory
}

func writeTransportReply(t *testing.T, helper *net.UnixConn, reply, rights []byte) {
	t.Helper()
	n, ancillary, err := helper.WriteMsgUnix(reply, rights, nil)
	if err != nil || n != len(reply) || ancillary != len(rights) {
		t.Fatalf("send synthetic reply: %d, %d, %v", n, ancillary, err)
	}
}

func finishTransportReply(t *testing.T, helper *net.UnixConn) {
	t.Helper()
	if err := helper.CloseWrite(); err != nil {
		t.Fatal(err)
	}
}

func assertHelperDirectory(t *testing.T, helper *net.UnixConn, directory *os.File) {
	t.Helper()
	var request [helperRequestSize]byte
	ancillaryBuffer := make([]byte, unix.CmsgSpace(4))
	n, ancillary, flags, _, err := helper.ReadMsgUnix(request[:], ancillaryBuffer)
	if err != nil {
		t.Fatal(err)
	}
	received := receivedTransportFile(t, ancillaryBuffer[:ancillary])
	defer received.Close()
	expected := encodeHelperRequest()
	if n != len(expected) || !bytes.Equal(request[:], expected[:]) || flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 {
		t.Fatalf("invalid request packet: %x, %d body bytes, flags %#x", request, n, flags)
	}
	want, wantErr := directory.Stat()
	got, gotErr := received.Stat()
	if wantErr != nil || gotErr != nil || !os.SameFile(want, got) {
		t.Fatalf("received descriptor did not refer to the supplied directory: %v, %v", wantErr, gotErr)
	}
}

func receivedTransportFile(t *testing.T, ancillary []byte) *os.File {
	t.Helper()
	messages, err := unix.ParseSocketControlMessage(ancillary)
	if err != nil || len(messages) != 1 {
		t.Fatalf("invalid descriptor message: %d, %v", len(messages), err)
	}
	fds, err := unix.ParseUnixRights(&messages[0])
	if err != nil || len(fds) != 1 {
		for _, fd := range fds {
			unix.Close(fd)
		}
		t.Fatalf("invalid received descriptors: %d, %v", len(fds), err)
	}
	return os.NewFile(uintptr(fds[0]), "quota-test-directory")
}
