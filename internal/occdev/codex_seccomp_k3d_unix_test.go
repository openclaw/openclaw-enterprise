//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"bytes"
	"fmt"
	"os"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

const unixBoundedDiagnosticTestsSupported = true

func fdIsNonBlocking(t *testing.T, f *os.File) bool {
	t.Helper()
	rawConn, err := f.SyscallConn()
	if err != nil {
		t.Fatalf("SyscallConn: %v", err)
	}
	var flags int
	var fcntlErr error
	if err := rawConn.Control(func(fd uintptr) {
		flags, fcntlErr = unix.FcntlInt(fd, unix.F_GETFL, 0)
	}); err != nil {
		t.Fatalf("rawConn.Control: %v", err)
	}
	if fcntlErr != nil {
		t.Fatalf("F_GETFL: %v", fcntlErr)
	}
	return flags&unix.O_NONBLOCK != 0
}

func fillPipeToCapacity(t *testing.T, f *os.File) {
	t.Helper()
	rawConn, err := f.SyscallConn()
	if err != nil {
		t.Fatalf("SyscallConn: %v", err)
	}
	block := bytes.Repeat([]byte("x"), 4096)
	var fillErr error
	if err := rawConn.Control(func(fd uintptr) {
		flags, fcntlErr := unix.FcntlInt(fd, unix.F_GETFL, 0)
		if fcntlErr != nil {
			fillErr = fcntlErr
			return
		}
		nonBlock := flags&unix.O_NONBLOCK != 0
		sizes := []int{512, 1}
		if nonBlock {
			sizes = []int{4096, 512, 1}
		}
		pfd := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
		for _, size := range sizes {
			for {
				pfd[0].Revents = 0
				ready, pollErr := unix.Poll(pfd, 0)
				if pollErr == unix.EINTR {
					continue
				}
				if pollErr != nil {
					fillErr = pollErr
					return
				}
				if ready == 0 || pfd[0].Revents&unix.POLLOUT == 0 {
					break
				}
				if pfd[0].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
					fillErr = fmt.Errorf("unexpected pipe revents: %#x", pfd[0].Revents)
					return
				}
				_, writeErr := unix.Write(int(fd), block[:size])
				if writeErr == unix.EINTR {
					continue
				}
				if writeErr == unix.EAGAIN || writeErr == unix.EWOULDBLOCK {
					break
				}
				if writeErr != nil {
					fillErr = writeErr
					return
				}
			}
		}
	}); err != nil {
		t.Fatalf("rawConn.Control: %v", err)
	}
	if fillErr != nil {
		t.Fatalf("fillPipeToCapacity: %v", fillErr)
	}
}

func newUnixStreamSocketPair(t *testing.T) (reader, writer *os.File) {
	t.Helper()
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil {
		t.Fatalf("Socketpair: %v", err)
	}
	unix.CloseOnExec(fds[0])
	unix.CloseOnExec(fds[1])
	return os.NewFile(uintptr(fds[0]), "unix-sock-reader"), os.NewFile(uintptr(fds[1]), "unix-sock-writer")
}

func fillSocketToCapacity(t *testing.T, f *os.File) {
	t.Helper()
	rawConn, err := f.SyscallConn()
	if err != nil {
		t.Fatalf("SyscallConn: %v", err)
	}
	block := bytes.Repeat([]byte("s"), 4096)
	var fillErr error
	if err := rawConn.Control(func(fd uintptr) {
		for _, size := range []int{4096, 512, 1} {
			for {
				_, sendErr := unix.SendmsgN(int(fd), block[:size], nil, nil, unix.MSG_DONTWAIT)
				if sendErr == unix.EINTR {
					continue
				}
				if sendErr == unix.EAGAIN || sendErr == unix.EWOULDBLOCK {
					break
				}
				if sendErr != nil {
					fillErr = sendErr
					return
				}
			}
		}
	}); err != nil {
		t.Fatalf("rawConn.Control: %v", err)
	}
	if fillErr != nil {
		t.Fatalf("fillSocketToCapacity: %v", fillErr)
	}
}

func reexecWithNonBlockingStderr(t *testing.T, readyEnv string) {
	t.Helper()
	if err := unix.SetNonblock(syscall.Stderr, true); err != nil {
		t.Fatalf("SetNonblock(stderr, true): %v", err)
	}
	if err := unix.Exec(os.Args[0], os.Args, append(os.Environ(), readyEnv+"=1")); err != nil {
		t.Fatalf("Exec: %v", err)
	}
}
