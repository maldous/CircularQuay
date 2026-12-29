//go:build !(aix || android || darwin || dragonfly || freebsd || illumos || ios || linux || netbsd || openbsd || solaris || windows)

package transport

type nativeSocketErrors = unsupportedSocketErrors
