//go:build windows

package transport

import "golang.org/x/sys/windows"

type nativeSocketErrors struct{}

func (nativeSocketErrors) values() []error {
	return []error{windows.WSAECONNREFUSED, windows.WSAECONNRESET, windows.WSAETIMEDOUT, windows.WSAENETUNREACH, windows.WSAEHOSTUNREACH}
}
