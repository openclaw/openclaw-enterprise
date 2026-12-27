//go:build aix || linux || solaris || zos || darwin || dragonfly || freebsd || netbsd || openbsd

package occcli

import (
	"context"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

type importTTYReader struct {
	ctx context.Context
	fd  int
}

func importTerminalReader(ctx context.Context, input *os.File) (io.Reader, error) {
	fd := int(input.Fd())
	settings, err := unix.IoctlGetTermios(fd, importGetTermios)
	if err != nil {
		return nil, err
	}
	// Poll waits for input. Keep read itself nonblocking even if readiness
	// changes, without setting O_NONBLOCK on the inherited file description.
	settings.Cc[unix.VMIN], settings.Cc[unix.VTIME] = 0, 0
	if err := unix.IoctlSetTermios(fd, importSetTermios, settings); err != nil {
		return nil, err
	}
	return importTTYReader{ctx, fd}, nil
}

func (r importTTYReader) Read(p []byte) (int, error) {
	fds := []unix.PollFd{{Fd: int32(r.fd), Events: unix.POLLIN}}
	for r.ctx.Err() == nil {
		ready, err := unix.Poll(fds, 100)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return 0, err
		}
		if ready == 0 {
			continue
		}
		if fds[0].Revents&unix.POLLIN == 0 {
			return 0, io.EOF
		}
		n, err := unix.Read(r.fd, p)
		if err == unix.EINTR || err == unix.EAGAIN {
			continue
		}
		if n == 0 && err == nil {
			return 0, io.EOF
		}
		return max(0, n), err
	}
	return 0, r.ctx.Err()
}
