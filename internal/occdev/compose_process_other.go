//go:build !darwin && !dragonfly && !freebsd && !linux && !netbsd && !openbsd

package occdev

import "os/exec"

func ownComposeProcessGroup(*exec.Cmd) (func() error, error) {
	return nil, checkKubernetesPlatform()
}
