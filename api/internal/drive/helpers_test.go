package drive

import (
	"io"
	"log/slog"
	"os"
	"syscall"
)

// In the tests the volumes are plain folders: one that is there is mounted, unless the test says it is not.
var unmountedInTests = map[string]bool{}

func init() {
	mountPoints = func() func(string) bool {
		return func(dir string) bool {
			info, err := os.Stat(dir)
			return err == nil && info.IsDir() && !unmountedInTests[dir]
		}
	}
}

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func owner(info os.FileInfo) (int, int) {
	st := info.Sys().(*syscall.Stat_t)
	return int(st.Uid), int(st.Gid)
}

// forgetSessionChecks drops the YouEye ID answers Drive keeps, as if sessionCheckFor had gone by.
func forgetSessionChecks(d *Drive) {
	d.checks.mu.Lock()
	defer d.checks.mu.Unlock()
	d.checks.answers = nil
}
