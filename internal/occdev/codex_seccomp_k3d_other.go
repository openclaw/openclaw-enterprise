//go:build !darwin && !dragonfly && !freebsd && !linux && !netbsd && !openbsd

package occdev

import "os/exec"

func codexErrnoCode(error) string            { return "" }
func codexExitSignal(*exec.ExitError) string { return "" }
