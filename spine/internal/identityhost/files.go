package identityhost

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// Files reads and replaces a host file; tests replace it.
type Files interface {
	Read(path string) ([]byte, os.FileMode, error)
	Replace(path string, data []byte, mode os.FileMode) error
}

type osFiles struct{}

func (osFiles) Read(path string) ([]byte, os.FileMode, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, 0, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() || info.Size() > 64<<20 {
		return nil, 0, fmt.Errorf("%s is not a regular file of a sane size", path)
	}
	raw, err := io.ReadAll(io.LimitReader(file, 64<<20))
	return raw, info.Mode().Perm(), err
}

func (osFiles) Replace(path string, data []byte, mode os.FileMode) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat, _ := info.Sys().(*syscall.Stat_t)
	tmp, err := os.CreateTemp(filepath.Dir(path), ".identity-route-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if stat != nil {
		if err := tmp.Chown(int(stat.Uid), int(stat.Gid)); err != nil {
			tmp.Close()
			return err
		}
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
