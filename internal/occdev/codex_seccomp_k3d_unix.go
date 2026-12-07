//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// codexDiagnosticWriteTimeout bounds best-effort failure reporting on pipes
	// and sockets so a full, stalled open reader cannot block probe cleanup.
	codexDiagnosticWriteTimeout = 250 * time.Millisecond
	// codexDiagnosticPipeChunk matches the POSIX _POSIX_PIPE_BUF guarantee so a
	// pipe/FIFO reported writable by poll accepts a chunk without blocking.
	codexDiagnosticPipeChunk = 512
)

// writeBestEffortNoSigpipe writes diagnostic output without triggering Go's
// runtime.sigpipe() termination when w refers to stdout (fd 1) or stderr (fd 2)
// backed by a closed pipe (os.(*File).Write raises SIGPIPE only on fd 1 and 2),
// and bounds pipe/socket writes to codexDiagnosticWriteTimeout without mutating
// inherited O_NONBLOCK flags.
func writeBestEffortNoSigpipe(w io.Writer, data []byte) {
	if w == nil || len(data) == 0 {
		return
	}
	if lw, ok := w.(*lockedWriter); ok {
		lw.mu.Lock()
		defer lw.mu.Unlock()
		w = lw.w
	}
	if f, ok := w.(*os.File); ok {
		var isPipe, isSocket bool
		if info, err := f.Stat(); err == nil {
			mode := info.Mode()
			isPipe = mode&os.ModeNamedPipe != 0
			isSocket = mode&os.ModeSocket != 0
		}
		bounded := isPipe || isSocket
		if rawConn, err := f.SyscallConn(); err == nil {
			handled := false
			ctrlErr := rawConn.Control(func(fd uintptr) {
				if !bounded && fd != uintptr(syscall.Stdout) && fd != uintptr(syscall.Stderr) {
					return
				}
				handled = true
				if bounded {
					writeFDBoundedNoSigpipe(int(fd), data, isSocket, codexDiagnosticWriteTimeout)
					return
				}
				writeFDNoSigpipe(int(fd), data)
			})
			if handled || errors.Is(ctrlErr, os.ErrClosed) {
				return
			}
		} else if errors.Is(err, os.ErrClosed) {
			return
		} else {
			fd := f.Fd()
			if bounded {
				writeFDBoundedNoSigpipe(int(fd), data, isSocket, codexDiagnosticWriteTimeout)
				return
			}
			if fd == uintptr(syscall.Stdout) || fd == uintptr(syscall.Stderr) {
				writeFDNoSigpipe(int(fd), data)
				return
			}
		}
	}
	_, _ = w.Write(data)
}

func writeFDBoundedNoSigpipe(fd int, data []byte, isSocket bool, budget time.Duration) {
	if fd < 0 || fd > math.MaxInt32 || len(data) == 0 || budget <= 0 {
		return
	}
	const maxPollTimeoutMs = 1<<31 - 1
	deadline := time.Now().Add(budget)
	remaining := data
	pfd := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
	for len(remaining) > 0 {
		rem := time.Until(deadline)
		if rem <= 0 {
			return
		}
		ms := (rem + time.Millisecond - 1) / time.Millisecond
		if ms > maxPollTimeoutMs {
			ms = maxPollTimeoutMs
		}
		pfd[0].Revents = 0
		ready, err := unix.Poll(pfd, int(ms))
		if err == unix.EINTR {
			continue
		}
		if err != nil || ready <= 0 {
			return
		}
		if pfd[0].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
			return
		}
		if pfd[0].Revents&unix.POLLOUT == 0 {
			return
		}
		var n int
		if isSocket {
			n, err = unix.SendmsgN(fd, remaining, nil, nil, unix.MSG_DONTWAIT)
		} else {
			chunk := remaining[:min(len(remaining), codexDiagnosticPipeChunk)]
			n, err = unix.Write(fd, chunk)
		}
		if n > 0 {
			remaining = remaining[n:]
		}
		if err == unix.EINTR || err == unix.EAGAIN || err == unix.EWOULDBLOCK {
			continue
		}
		if err != nil || n == 0 {
			return
		}
	}
}

func writeFDNoSigpipe(fd int, data []byte) {
	if fd < 0 {
		return
	}
	remaining := data
	for len(remaining) > 0 {
		n, err := syscall.Write(fd, remaining)
		if n > 0 {
			remaining = remaining[n:]
		}
		if err == syscall.EINTR {
			continue
		}
		if err != nil || n == 0 {
			return
		}
	}
}

func codexErrnoCode(err error) string {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return ""
	}
	switch errno {
	case syscall.ENOENT:
		return "ENOENT"
	case syscall.EACCES:
		return "EACCES"
	case syscall.EPERM:
		return "EPERM"
	case syscall.ENOTDIR:
		return "ENOTDIR"
	case syscall.EISDIR:
		return "EISDIR"
	case syscall.ENOEXEC:
		return "ENOEXEC"
	case syscall.E2BIG:
		return "E2BIG"
	default:
		return ""
	}
}

func codexExitSignal(exitErr *exec.ExitError) string {
	if exitErr == nil || exitErr.ProcessState == nil {
		return ""
	}
	ws, ok := exitErr.ProcessState.Sys().(syscall.WaitStatus)
	if !ok || !ws.Signaled() {
		return ""
	}
	return codexSignalName(ws.Signal())
}

func codexSignalName(sig syscall.Signal) string {
	switch sig {
	case syscall.SIGHUP:
		return "SIGHUP"
	case syscall.SIGINT:
		return "SIGINT"
	case syscall.SIGQUIT:
		return "SIGQUIT"
	case syscall.SIGILL:
		return "SIGILL"
	case syscall.SIGTRAP:
		return "SIGTRAP"
	case syscall.SIGABRT:
		return "SIGABRT"
	case syscall.SIGBUS:
		return "SIGBUS"
	case syscall.SIGFPE:
		return "SIGFPE"
	case syscall.SIGKILL:
		return "SIGKILL"
	case syscall.SIGSEGV:
		return "SIGSEGV"
	case syscall.SIGPIPE:
		return "SIGPIPE"
	case syscall.SIGALRM:
		return "SIGALRM"
	case syscall.SIGTERM:
		return "SIGTERM"
	case syscall.SIGSYS:
		return "SIGSYS"
	default:
		return fmt.Sprintf("SIG%d", int(sig))
	}
}
