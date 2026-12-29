//go:build linux

package quota

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const helperExchangeTimeout = 5 * time.Second

type helperSocketSetup struct {
	socketpair      func(int, int, int) ([2]int, error)
	peerCredentials func(int, int, int) (*unix.Ucred, error)
	setOption       func(int, int, int, int) error
	fileConn        func(*os.File) (*net.UnixConn, error)
}

// newHelperConnection creates a private packet channel. The child socket is
// passed only to the verified helper and closed in the parent after launch.
func newHelperConnection() (*net.UnixConn, *os.File, unix.Ucred, error) {
	return newHelperConnectionWithSetup(helperSocketSetup{
		socketpair: unix.Socketpair, peerCredentials: unix.GetsockoptUcred,
		setOption: unix.SetsockoptInt, fileConn: helperUnixConn,
	})
}

func newHelperConnectionWithSetup(setup helperSocketSetup) (*net.UnixConn, *os.File, unix.Ucred, error) {
	pair, err := setup.socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, nil, unix.Ucred{}, err
	}
	parentFile := os.NewFile(uintptr(pair[0]), "quota-caller")
	defer parentFile.Close()
	childFile := os.NewFile(uintptr(pair[1]), "quota-helper")
	parentIdentity, err := setup.peerCredentials(pair[1], unix.SOL_SOCKET, unix.SO_PEERCRED)
	if err != nil {
		return nil, nil, unix.Ucred{}, errors.Join(err, childFile.Close())
	}
	// Per-packet credentials identify the launched child and distinguish
	// even a zero-length record from socket shutdown.
	if err := setup.setOption(pair[0], unix.SOL_SOCKET, unix.SO_PASSCRED, 1); err != nil {
		return nil, nil, unix.Ucred{}, errors.Join(err, childFile.Close())
	}
	parent, err := setup.fileConn(parentFile)
	if err != nil {
		return nil, nil, unix.Ucred{}, errors.Join(err, childFile.Close())
	}
	return parent, childFile, *parentIdentity, nil
}

// helperUnixConn returns a separately owned, pollable connection.
func helperUnixConn(file *os.File) (*net.UnixConn, error) {
	return helperUnixConnWithConversion(file, net.FileConn)
}

func helperUnixConnWithConversion(file *os.File, convert func(*os.File) (net.Conn, error)) (*net.UnixConn, error) {
	connection, err := convert(file)
	if err != nil {
		return nil, err
	}
	unixConnection, ok := connection.(*net.UnixConn)
	if !ok {
		return nil, errors.Join(errInvalidHelperFrame, connection.Close())
	}
	return unixConnection, nil
}

// exchangeHelperRequest uses one packet in each direction. The caller must
// additionally verify successful termination of the actual helper before
// trusting the response. The connection is single-use and owned by the caller.
func exchangeHelperRequest(ctx context.Context, connection *net.UnixConn, directory *os.File, peer unix.Ucred) ([helperResponseSize]byte, error) {
	if err := ctx.Err(); err != nil {
		return [helperResponseSize]byte{}, err
	}
	deadline := time.Now().Add(helperExchangeTimeout)
	if limit, ok := ctx.Deadline(); ok && limit.Before(deadline) {
		deadline = limit
	}
	if err := connection.SetDeadline(deadline); err != nil {
		return [helperResponseSize]byte{}, err
	}
	// Cancellation already refuses the result. Closing wakes a pending read,
	// and the socket deadline bounds that read even if Close fails.
	stop := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer stop()
	reply, err := exchangeHelperPackets(connection, directory, peer)
	if canceled := ctx.Err(); canceled != nil {
		return [helperResponseSize]byte{}, canceled
	}
	return reply, err
}

func exchangeHelperPackets(connection *net.UnixConn, directory *os.File, peer unix.Ucred) ([helperResponseSize]byte, error) {
	if err := sendHelperRequest(connection, directory); err != nil {
		return [helperResponseSize]byte{}, err
	}
	var reply [helperResponseSize]byte
	n, err := readHelperPacket(connection, reply[:], peer)
	if err != nil {
		return [helperResponseSize]byte{}, err
	}
	if n != len(reply) {
		return [helperResponseSize]byte{}, errInvalidHelperFrame
	}
	var extra [1]byte
	if _, err := readHelperPacket(connection, extra[:], peer); !errors.Is(err, io.EOF) {
		return [helperResponseSize]byte{}, errInvalidHelperFrame
	}
	return reply, nil
}

func readHelperPacket(connection *net.UnixConn, data []byte, peer unix.Ucred) (int, error) {
	control := make([]byte, unix.CmsgSpace(unix.SizeofUcred))
	n, ancillary, flags, _, err := connection.ReadMsgUnix(data, control)
	atEOF := errors.Is(err, io.EOF)
	if err != nil && !atEOF {
		return 0, err
	}
	actual, controlErr := helperPacketCredentials(control[:ancillary])
	if flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 {
		return 0, errInvalidHelperFrame
	}
	if atEOF && ancillary == 0 {
		return 0, io.EOF
	}
	if controlErr != nil || actual != peer {
		return 0, errInvalidHelperFrame
	}
	return n, nil
}

func helperPacketCredentials(control []byte) (unix.Ucred, error) {
	messages, err := unix.ParseSocketControlMessage(control)
	if err != nil {
		return unix.Ucred{}, errInvalidHelperFrame
	}
	// Reject all extra records, but release any descriptors that fit in the
	// control buffer. Linux discards the excess on a truncated message.
	for index := range messages {
		closeUnexpectedHelperRights(&messages[index])
	}
	if len(messages) != 1 {
		return unix.Ucred{}, errInvalidHelperFrame
	}
	credential, err := unix.ParseUnixCredentials(&messages[0])
	if err != nil {
		return unix.Ucred{}, errInvalidHelperFrame
	}
	return *credential, nil
}

func closeUnexpectedHelperRights(message *unix.SocketControlMessage) {
	if message.Header.Level != unix.SOL_SOCKET || message.Header.Type != unix.SCM_RIGHTS {
		return
	}
	descriptors, _ := unix.ParseUnixRights(message)
	for _, descriptor := range descriptors {
		_ = unix.Close(descriptor)
	}
}

func sendHelperRequest(connection *net.UnixConn, directory *os.File) error {
	return sendHelperRequestWithHandle(connection, directory, (*os.File).SyscallConn)
}

func sendHelperRequestWithHandle(connection *net.UnixConn, directory *os.File, openHandle func(*os.File) (syscall.RawConn, error)) error {
	if directory == nil {
		return errInvalidHelperFrame
	}
	info, err := directory.Stat()
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errInvalidHelperFrame
	}
	handle, err := openHandle(directory)
	if err != nil {
		return err
	}
	// Control pins the descriptor throughout sendmsg, including a concurrent
	// Close on the source file. Passing an integer from Fd cannot do that.
	var sendErr error
	handleErr := handle.Control(func(fd uintptr) {
		request := encodeHelperRequest()
		rights := unix.UnixRights(int(fd))
		written, ancillary, err := connection.WriteMsgUnix(request[:], rights, nil)
		sendErr = validateHelperSend(written, ancillary, len(rights), err)
	})
	return errors.Join(handleErr, sendErr)
}

func validateHelperSend(written, ancillary, expectedAncillary int, err error) error {
	if err == nil && (written != helperRequestSize || ancillary != expectedAncillary) {
		return errInvalidHelperFrame
	}
	return err
}
