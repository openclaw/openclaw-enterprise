//go:build !aix && !linux && !solaris && !zos && !darwin && !dragonfly && !freebsd && !netbsd && !openbsd && !windows

package occcli

import (
	"context"
	"errors"
	"io"
	"os"
)

func importTerminalReader(context.Context, *os.File) (io.Reader, error) {
	return nil, errors.New("cancellable terminal input is unavailable")
}
