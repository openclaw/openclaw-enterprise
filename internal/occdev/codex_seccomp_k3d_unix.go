//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"syscall"
)

// writeBestEffortNoSigpipe writes diagnostic output without triggering Go's
// runtime.sigpipe() termination when w refers to stdout (fd 1) or stderr (fd 2)
// backed by a closed pipe (os.(*File).Write raises SIGPIPE only on fd 1 and 2).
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
		if rawConn, err := f.SyscallConn(); err == nil {
			remaining := data
			handled := false
			_ = rawConn.Write(func(fd uintptr) bool {
				if fd != uintptr(syscall.Stdout) && fd != uintptr(syscall.Stderr) {
					return true
				}
				handled = true
				for len(remaining) > 0 {
					n, err := syscall.Write(int(fd), remaining)
					if n > 0 {
						remaining = remaining[n:]
					}
					if err == syscall.EINTR {
						continue
					}
					if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK {
						return false
					}
					if err != nil || n == 0 {
						return true
					}
				}
				return true
			})
			if handled {
				return
			}
		} else if fd := f.Fd(); fd == uintptr(syscall.Stdout) || fd == uintptr(syscall.Stderr) {
			writeFDNoSigpipe(int(fd), data)
			return
		}
	}
	_, _ = w.Write(data)
}

func writeFDNoSigpipe(fd int, data []byte) {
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
