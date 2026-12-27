//go:build darwin || dragonfly || freebsd || netbsd || openbsd

package occcli

import "golang.org/x/sys/unix"

const importGetTermios = unix.TIOCGETA
const importSetTermios = unix.TIOCSETA
