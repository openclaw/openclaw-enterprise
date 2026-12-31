//go:build darwin || linux

package occcli

import (
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// Walk the supplied spelling, not a pre-cleaned path: resolving "link/../file"
// could otherwise select a different file from the one the operator named.
func gatewayParent(path string, protected bool) (*os.File, string, error) {
	bad := errors.New("use a local file without symbolic links or parent traversal")
	if path == "" || strings.HasSuffix(path, "/") {
		return nil, "", bad
	}
	if !filepath.IsAbs(path) {
		cwd, err := os.Getwd()
		if err != nil {
			return nil, "", bad
		}
		path = cwd + "/" + path
	}
	parts := strings.Split(path, "/")
	name := parts[len(parts)-1]
	if name == "." || name == ".." {
		return nil, "", bad
	}
	fd, e := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if e != nil {
		return nil, "", bad
	}
	for _, p := range parts[:len(parts)-1] {
		if p == "" || p == "." {
			continue
		}
		if p == ".." {
			unix.Close(fd)
			return nil, "", bad
		}
		next, e := unix.Openat(fd, p, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		unix.Close(fd)
		if e != nil {
			return nil, "", bad
		}
		fd = next
		if protected {
			var st unix.Stat_t
			if unix.Fstat(fd, &st) != nil || (st.Uid != 0 && int(st.Uid) != os.Geteuid()) || (st.Mode&0022 != 0 && st.Mode&unix.S_ISVTX == 0) {
				unix.Close(fd)
				return nil, "", errors.New("private import storage requires trusted directory ancestors")
			}
		}
	}
	return os.NewFile(uintptr(fd), "gateway-directory"), name, nil
}

func protectedImportScratch(path string) (string, error) {
	// macOS can spell its system temporary root through /var. Use only the
	// resolved, checked path when making and reopening the verifier's private copy.
	root, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", errors.New("cannot resolve protected import scratch")
	}
	dir, _, err := gatewayParent(root+"/scratch", true)
	if err != nil {
		return "", err
	}
	dir.Close()
	return root, nil
}

func openGatewayReceipt(path string) (*os.File, *os.File, error) {
	dir, name, e := gatewayParent(path, true)
	if e != nil {
		return nil, nil, e
	}
	var parent unix.Stat_t
	if unix.Fstat(int(dir.Fd()), &parent) != nil || int(parent.Uid) != os.Geteuid() || parent.Mode&0022 != 0 {
		dir.Close()
		return nil, nil, errors.New("use an owned receipt directory not writable by others")
	}
	fd, e := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if e != nil {
		dir.Close()
		return nil, nil, errors.New("cannot open private Gateway receipt; apply needs a new file, resume needs the original")
	}
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || int(st.Uid) != os.Geteuid() || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Mode&0077 != 0 || st.Mode&0200 != 0 || st.Mode&07000 != 0 || st.Nlink != 1 || st.Size > maxGatewayReceipt {
		unix.Close(fd)
		dir.Close()
		return nil, nil, errors.New("Gateway receipt must be an owned, private read-only regular file with no other hard links within the size limit")
	}
	return os.NewFile(uintptr(fd), "gateway-receipt"), dir, nil
}

func openImportArchive(path string, protected bool) (*os.File, error) {
	// Local preparation follows ordinary directory paths. Transfers pin a
	// link-free parent. Apply the same final-entry flags in both modes.
	parent := unix.AT_FDCWD
	if protected {
		dir, name, err := gatewayParent(path, false)
		if err != nil {
			return nil, err
		}
		defer dir.Close()
		parent, path = int(dir.Fd()), name
	}
	fd, e := unix.Openat(parent, path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if e != nil {
		return nil, errors.New("cannot open regular local backup without following links")
	}
	return os.NewFile(uintptr(fd), "gateway-backup"), nil
}

// Prepare on the receipt filesystem. Linkat (without replacement) publishes
// only fully written bytes. Keep the parent and file pinned through the final
// pre-dispatch check. Never remove a different entry during rollback.
func publishGatewayReceipt(path string, data []byte, ready func() error) (err error) {
	if err = ready(); err != nil {
		return err
	}
	dir, name, e := gatewayParent(path, true)
	if e != nil {
		return e
	}
	defer dir.Close()
	dfd := int(dir.Fd())
	var parent unix.Stat_t
	if unix.Fstat(dfd, &parent) != nil || int(parent.Uid) != os.Geteuid() || parent.Mode&0022 != 0 {
		return errors.New("use an owned receipt directory not writable by others")
	}
	tmp := ".occ-import-" + rand.Text()
	fd, e := unix.Openat(dfd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if e != nil {
		return errors.New("cannot stage a private Gateway receipt")
	}
	file := os.NewFile(uintptr(fd), "pending-gateway-receipt")
	defer file.Close()
	var owned unix.Stat_t
	if unix.Fstat(fd, &owned) != nil {
		return errors.New("cannot verify staged receipt identity; inspect the private directory; no request sent")
	}
	unlinkOwned := func(n string) bool {
		var current unix.Stat_t
		return unix.Fstatat(dfd, n, &current, unix.AT_SYMLINK_NOFOLLOW) == nil && current.Ino == owned.Ino && current.Dev == owned.Dev && unix.Unlinkat(dfd, n, 0) == nil
	}
	var published bool
	defer func() {
		if err == nil {
			return
		}
		clean := true
		if published {
			clean = unlinkOwned(name)
		}
		if tmp != "" && !unlinkOwned(tmp) {
			clean = false
		}
		if !clean || dir.Sync() != nil {
			err = errors.New("cannot confirm local receipt cleanup; no provisioning request sent; inspect the private directory before continuing")
		}
	}()
	if _, e = file.Write(data); e != nil || file.Chmod(0400) != nil || file.Sync() != nil {
		return errors.New("could not sync staged receipt; no provisioning request sent")
	}
	if err = ready(); err != nil {
		return err
	}
	if unix.Linkat(dfd, tmp, dfd, name, 0) != nil {
		return errors.New("cannot publish private Gateway receipt; Apply needs a new file")
	}
	published = true
	if !unlinkOwned(tmp) {
		return errors.New("cannot finish private receipt publication; no provisioning request sent")
	}
	tmp = ""
	if file.Close() != nil || dir.Sync() != nil {
		return errors.New("could not finish syncing the receipt; no provisioning request sent")
	}
	return ready()
}
