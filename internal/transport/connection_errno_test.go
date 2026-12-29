package transport

import (
	"errors"
	"net"
	"os"
	"runtime"
	"testing"
)

func TestUnsupportedSocketErrorsNeverClassifyByErrno(t *testing.T) {
	empty := unsupportedSocketErrors{}
	if len(empty.values()) != 0 {
		t.Fatal("unsupported targets must have no native errno mapping")
	}
	for _, err := range []error{nil, errors.New("connection refused"), &net.OpError{Op: "dial", Err: errors.New("unclassified")}} {
		if positiveConnectionFailure(err, empty) {
			t.Fatal("unsupported mapping admitted an unclassified failure")
		}
	}
	for _, err := range []error{&net.DNSError{IsTemporary: true}, &net.OpError{Op: "dial", Err: os.ErrDeadlineExceeded}} {
		if !positiveConnectionFailure(err, empty) {
			t.Fatal("lost an independent DNS or timeout signal")
		}
	}
}

func TestSocketErrorMappingUsesIdentityAcrossWrappers(t *testing.T) {
	refused := errors.New("connection refused")
	allowed := []error{refused}
	wrapped := &net.OpError{Op: "dial", Err: refused}
	if !matchesConnectionErrno(wrapped, allowed) {
		t.Fatal("lost a verified native error inside a dial failure")
	}
	if matchesConnectionErrno(errors.New(refused.Error()), allowed) {
		t.Fatal("a matching message alone must not authorize fallback")
	}
}

func TestTargetConnectionErrors(t *testing.T) {
	target := nativeSocketErrors{}
	if runtime.GOOS == "js" && len(target.values()) != 0 {
		t.Fatal("browser target has no verified socket mapping")
	}
	for _, cause := range target.values() {
		dial := &net.OpError{Op: "dial", Err: cause}
		if !positiveConnectionFailure(dial, target) {
			t.Fatal("verified native errno lost")
		}
		if !dial.Timeout() && positiveConnectionFailure(dial, unsupportedSocketErrors{}) {
			t.Fatal("native mapping leaked into an unsupported target")
		}
	}
}
