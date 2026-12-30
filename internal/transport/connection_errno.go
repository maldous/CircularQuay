package transport

import (
	"errors"
	"net"
)

type socketErrors interface {
	values() []error
}

// Each target supplies its own verified socket errors. An unsupported
// platform cannot infer availability from a native errno. Explicit timeouts
// and temporary DNS errors remain independent signals.
type unsupportedSocketErrors struct{}

func (unsupportedSocketErrors) values() []error { return nil }

func positiveConnectionFailure(err error, mapping socketErrors) bool {
	var dns *net.DNSError
	if errors.As(err, &dns) {
		return dns.Timeout() || dns.Temporary()
	}
	var op *net.OpError
	return errors.As(err, &op) && (op.Timeout() || matchesConnectionErrno(err, mapping.values()))
}

func matchesConnectionErrno(err error, allowed []error) bool {
	for _, value := range allowed {
		if errors.Is(err, value) {
			return true
		}
	}
	return false
}
