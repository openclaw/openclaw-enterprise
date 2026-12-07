//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"fmt"
	"os"
	"syscall"
)

func checkKubernetesPlatform() error { return nil }

func privateOwned(path string, directory bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) || info.Mode().Perm()&0077 != 0 || info.IsDir() != directory || (!directory && !info.Mode().IsRegular()) {
		return fmt.Errorf("%s must be private and owned by the current user", path)
	}
	return nil
}

func checkStateAncestorMode(path string, info os.FileInfo) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || (stat.Uid != uint32(os.Geteuid()) && stat.Uid != 0) {
		return fmt.Errorf("state directory ancestor must be owned by the current user or root: %s", path)
	}
	mode := info.Mode()
	if mode.Perm()&0o022 != 0 && mode&os.ModeSticky == 0 {
		return fmt.Errorf("state directory ancestor must not be group- or world-writable without the sticky bit: %s", path)
	}
	return nil
}

func ownedStateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("state directory must have a canonical parent without symlinks")
	}
	if !info.IsDir() {
		return fmt.Errorf("state directory parent is not a directory: %s", path)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("%s must be owned by the current user", path)
	}
	return checkStateAncestorMode(path, info)
}

// Keep a start and stop from operating on the same owned state concurrently.
func lockState(directory string) (*os.File, error) {
	file, err := os.Open(directory)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, fmt.Errorf("development lifecycle is already using %s", directory)
	}
	return file, nil
}
