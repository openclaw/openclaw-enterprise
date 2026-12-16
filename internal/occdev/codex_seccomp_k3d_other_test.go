//go:build !darwin && !dragonfly && !freebsd && !linux && !netbsd && !openbsd

package occdev

import (
	"os"
	"testing"
)

const unixBoundedDiagnosticTestsSupported = false

func fdIsNonBlocking(*testing.T, *os.File) bool                    { return false }
func fillPipeToCapacity(*testing.T, *os.File)                      {}
func newUnixStreamSocketPair(*testing.T) (reader, writer *os.File) { return nil, nil }
func fillSocketToCapacity(*testing.T, *os.File)                    {}
func reexecWithNonBlockingStderr(*testing.T, string)               {}
