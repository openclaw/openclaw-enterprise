package occcli

import (
	"context"
	"io"
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/windows"
)

var cancelConsoleRead = windows.NewLazySystemDLL("kernel32.dll").NewProc("CancelSynchronousIo")

type importConsoleReader struct {
	ctx   context.Context
	input *os.File
}

func importTerminalReader(ctx context.Context, input *os.File) (io.Reader, error) {
	if err := cancelConsoleRead.Find(); err != nil {
		return nil, err
	}
	return importConsoleReader{ctx, input}, nil
}

func (r importConsoleReader) Read(p []byte) (int, error) {
	// File.Read uses synchronous ReadConsole and handles UTF-16 conversion.
	// Cancel only this call, not other I/O on an inherited console handle.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var thread windows.Handle
	process := windows.CurrentProcess()
	if err := windows.DuplicateHandle(process, windows.CurrentThread(), process, &thread, windows.THREAD_TERMINATE, false, 0); err != nil {
		return 0, err
	}
	defer windows.CloseHandle(thread)
	readDone, cancelDone := make(chan struct{}), make(chan struct{})
	stop := context.AfterFunc(r.ctx, func() {
		defer close(cancelDone)
		// Cancellation can win just before ReadConsole starts. Keep the
		// thread pinned until the read and its cancellation have both ended.
		for {
			cancelConsoleRead.Call(uintptr(thread))
			select {
			case <-readDone:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	})
	defer func() {
		close(readDone)
		if !stop() {
			<-cancelDone
		}
	}()
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.input.Read(p)
}
