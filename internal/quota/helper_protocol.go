package quota

import (
	"bytes"
	"encoding/binary"
	"errors"
)

const (
	helperProtocolVersion = 1
	helperReadStatus      = 1
	helperEnforcedFlag    = 1

	helperResultOK          = 0
	helperResultUnsupported = 1
	helperResultUnenforced  = 2
	helperResultPrivileged  = 3

	helperRequestSize  = 4
	helperResponseSize = 36
)

var errInvalidHelperFrame = errors.New("invalid quota helper frame")

func encodeHelperRequest() [helperRequestSize]byte {
	return [helperRequestSize]byte{helperProtocolVersion, helperReadStatus, 0, 0}
}

func decodeHelperRequest(frame []byte) error {
	request := encodeHelperRequest()
	if !bytes.Equal(frame, request[:]) {
		return errInvalidHelperFrame
	}
	return nil
}

// encodeHelperResponse emits the fixed wire representation of a quota result.
// Only complete enforced status or an empty status with a known error is valid.
func encodeHelperResponse(status Status, result error) ([helperResponseSize]byte, error) {
	if result != nil {
		return encodeHelperFailure(status, result)
	}
	if !status.UserEnforced {
		return [helperResponseSize]byte{}, errInvalidHelperFrame
	}
	frame := [helperResponseSize]byte{helperProtocolVersion, helperResultOK, helperEnforcedFlag, 0}
	binary.BigEndian.PutUint64(frame[4:12], status.HardBytes)
	binary.BigEndian.PutUint64(frame[12:20], status.UsedBytes)
	binary.BigEndian.PutUint64(frame[20:28], status.HardInodes)
	binary.BigEndian.PutUint64(frame[28:36], status.UsedInodes)
	return frame, nil
}

func encodeHelperFailure(status Status, result error) ([helperResponseSize]byte, error) {
	if status != (Status{}) {
		return [helperResponseSize]byte{}, errInvalidHelperFrame
	}
	frame := [helperResponseSize]byte{helperProtocolVersion}
	switch result {
	case ErrUnsupported:
		frame[1] = helperResultUnsupported
	case ErrUnenforced:
		frame[1] = helperResultUnenforced
	case ErrPrivileged:
		frame[1] = helperResultPrivileged
	default:
		return [helperResponseSize]byte{}, errInvalidHelperFrame
	}
	return frame, nil
}

// decodeHelperResponse validates the frame before returning any quota status.
// Transport authentication and the filesystem binding are separate requirements.
func decodeHelperResponse(frame []byte) (Status, error) {
	if len(frame) != helperResponseSize || frame[0] != helperProtocolVersion || frame[3] != 0 {
		return Status{}, errInvalidHelperFrame
	}
	if frame[1] != helperResultOK {
		return Status{}, decodeHelperFailure(frame)
	}
	if frame[2] != helperEnforcedFlag {
		return Status{}, errInvalidHelperFrame
	}
	return Status{
		HardBytes:    binary.BigEndian.Uint64(frame[4:12]),
		UsedBytes:    binary.BigEndian.Uint64(frame[12:20]),
		HardInodes:   binary.BigEndian.Uint64(frame[20:28]),
		UsedInodes:   binary.BigEndian.Uint64(frame[28:36]),
		UserEnforced: true,
	}, nil
}

func decodeHelperFailure(frame []byte) error {
	var zeroCounters [32]byte
	if frame[2] != 0 || !bytes.Equal(frame[4:], zeroCounters[:]) {
		return errInvalidHelperFrame
	}
	switch frame[1] {
	case helperResultUnsupported:
		return ErrUnsupported
	case helperResultUnenforced:
		return ErrUnenforced
	case helperResultPrivileged:
		return ErrPrivileged
	default:
		return errInvalidHelperFrame
	}
}
