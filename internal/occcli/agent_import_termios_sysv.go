//go:build aix || linux || solaris || zos

package occcli

import "golang.org/x/sys/unix"

const importGetTermios = unix.TCGETS
const importSetTermios = unix.TCSETS
