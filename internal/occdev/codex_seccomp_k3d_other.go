//go:build !darwin && !dragonfly && !freebsd && !linux && !netbsd && !openbsd

package occdev

import (
	"io"
	"os/exec"
)

func writeBestEffortNoSigpipe(w io.Writer, data []byte) {
	if w == nil || len(data) == 0 {
		return
	}
	_, _ = w.Write(data)
}

func codexErrnoCode(error) string            { return "" }
func codexExitSignal(*exec.ExitError) string { return "" }
