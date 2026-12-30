package quota

import (
	"errors"
	"testing"
)

func TestHelperProtocolRequestWire(t *testing.T) {
	want := [4]byte{1, 1, 0, 0}
	if got := encodeHelperRequest(); got != want {
		t.Errorf("encoded request = %v, want %v", got, want)
	}
	if err := decodeHelperRequest(want[:]); err != nil {
		t.Errorf("valid request refused: %v", err)
	}
}

func TestHelperProtocolRequestRefusesInvalidFrames(t *testing.T) {
	tests := map[string][]byte{
		"empty":           nil,
		"truncated":       {1, 1, 0},
		"trailing byte":   {1, 1, 0, 0, 0},
		"unknown version": {2, 1, 0, 0},
		"unknown opcode":  {1, 2, 0, 0},
		"first reserved":  {1, 1, 1, 0},
		"second reserved": {1, 1, 0, 1},
	}
	for name, frame := range tests {
		t.Run(name, func(t *testing.T) {
			if err := decodeHelperRequest(frame); err != errInvalidHelperFrame {
				t.Fatalf("invalid request error = %v", err)
			}
		})
	}
}

func TestHelperProtocolSuccessWire(t *testing.T) {
	want := [36]byte{
		1, 0, 1, 0,
		0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
		0, 0, 0, 0, 0, 0, 0, 0,
		0x80, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
		0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80,
	}
	status := Status{
		HardBytes:    0xffffffffffffffff,
		UsedBytes:    0,
		HardInodes:   0x8001020304050607,
		UsedInodes:   0x1020304050607080,
		UserEnforced: true,
	}
	if got, err := encodeHelperResponse(status, nil); err != nil || got != want {
		t.Errorf("encoded response = %x, %v, want %x", got, err, want)
	}
	if got, err := decodeHelperResponse(want[:]); err != nil || got != status {
		t.Errorf("decoded response = %+v, %v, want %+v", got, err, status)
	}
}

func TestHelperProtocolFailureWire(t *testing.T) {
	tests := []struct {
		name   string
		result byte
		err    error
	}{
		{"unsupported", 1, ErrUnsupported},
		{"unenforced", 2, ErrUnenforced},
		{"privileged", 3, ErrPrivileged},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			want := [36]byte{1, test.result, 0, 0}
			if got, err := encodeHelperResponse(Status{}, test.err); err != nil || got != want {
				t.Errorf("encoded failure = %x, %v, want %x", got, err, want)
			}
			if status, err := decodeHelperResponse(want[:]); err != test.err || status != (Status{}) {
				t.Errorf("decoded failure = %+v, %v, want zero status and %v", status, err, test.err)
			}
		})
	}
}

func TestHelperProtocolResponseRefusesInvalidFrames(t *testing.T) {
	success := [36]byte{1, 0, 1, 0, 0, 0, 0, 1}
	trailing := append(success[:], 0)
	tests := map[string][]byte{
		"empty":           nil,
		"truncated":       success[:35],
		"trailing byte":   trailing,
		"unknown version": alteredHelperFrame(success, 0, 2),
		"unknown result":  alteredHelperFrame([36]byte{1, 1}, 1, 4),
		"missing flag":    alteredHelperFrame(success, 2, 0),
		"extra flag":      alteredHelperFrame(success, 2, 3),
		"reserved byte":   alteredHelperFrame(success, 3, 1),
		"failure flag":    alteredHelperFrame([36]byte{1, 1}, 2, 1),
		"hard bytes":      alteredHelperFrame([36]byte{1, 1}, 11, 1),
		"used bytes":      alteredHelperFrame([36]byte{1, 1}, 19, 1),
		"hard inodes":     alteredHelperFrame([36]byte{1, 1}, 27, 1),
		"used inodes":     alteredHelperFrame([36]byte{1, 1}, 35, 1),
	}
	for name, frame := range tests {
		t.Run(name, func(t *testing.T) {
			if status, err := decodeHelperResponse(frame); err != errInvalidHelperFrame || status != (Status{}) {
				t.Fatalf("invalid response = %+v, %v", status, err)
			}
		})
	}
}

func alteredHelperFrame(frame [36]byte, offset int, value byte) []byte {
	frame[offset] = value
	return frame[:]
}

func TestHelperProtocolResponseRefusesInvalidResults(t *testing.T) {
	tests := []struct {
		name   string
		status Status
		err    error
	}{
		{"unenforced success", Status{HardBytes: 1}, nil},
		{"unknown error", Status{}, errors.New("synthetic")},
		{"failure with flag", Status{UserEnforced: true}, ErrPrivileged},
		{"failure with data", Status{UsedInodes: 1}, ErrUnsupported},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if frame, err := encodeHelperResponse(test.status, test.err); err != errInvalidHelperFrame || frame != ([36]byte{}) {
				t.Fatalf("invalid result = %x, %v", frame, err)
			}
		})
	}
}
