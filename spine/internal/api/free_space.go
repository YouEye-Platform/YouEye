package api

import (
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// freeSpaceRoot: the Control Panel asks only about YouEye's own data.
const freeSpaceRoot = storage.DataMountpoint

// freeSpaceRead is what staging may use at path (tests replace it): statfs of path, or of its closest folder that
// exists, without the system reserve.
var freeSpaceRead = func(path string) (uint64, error) {
	storage.SettleReserve()
	var stat syscall.Statfs_t
	for {
		err := syscall.Statfs(path, &stat)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.ENOENT) || path == freeSpaceRoot {
			return 0, err
		}
		path = filepath.Dir(path)
	}
	return storage.OutsideReserve(path, stat.Bavail*uint64(stat.Bsize)), nil
}

// handleFreeSpace answers GET /api/appliance/free-space?path=/var/lib/youeye/…: the space the Control Panel's
// staging (a shared folder's backup or restore, an app file upload, an app update's recovery copy) may use there.
// The Control Panel's statfs counts the system reserve on Data as free; this does not (storage.OutsideReserve).
func (s *Server) handleFreeSpace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	path := r.URL.Query().Get("path")
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || (path != freeSpaceRoot && !strings.HasPrefix(path, freeSpaceRoot+"/")) {
		errorResponse(w, "path must be a clean absolute path under "+freeSpaceRoot, http.StatusBadRequest)
		return
	}
	free, err := freeSpaceRead(path)
	if err != nil {
		errorResponse(w, "free space can't be read: "+err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, map[string]any{"path": path, "free_bytes": free})
}
