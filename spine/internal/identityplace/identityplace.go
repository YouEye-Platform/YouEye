// Package identityplace holds what Spine and the Control Panel share about YouEye ID: its container (youeye-id),
// its port, Spine's narrow door into it, and the files on the host it reads its secrets from (its internal API's
// token, its database logins' passwords).
package identityplace

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const (
	// Container is YouEye ID's own container.
	Container = "youeye-id"
	// ControlContainer is the Control Panel's container: YouEye ID's internal API answers only it, and on a box
	// an older release installed YouEye ID ran beside it (routes a restored backup brings may still point there).
	ControlContainer = "youeye-control"
	// Port is the port YouEye ID serves on.
	Port = 3001

	// DoorSocket is the host side of YouEye ID's narrow door to Spine: a
	// second Spine socket that answers only the reads sign-in needs
	// (spine/internal/api/identity_door.go). It has a folder of its own, so
	// the proxy device that carries it into youeye-id reaches nothing else.
	DoorSocket = "/var/run/youeye-id/spine.sock"
	// DoorSocketInContainer is where the door appears inside youeye-id; the
	// unit's SPINE_SOCKET points at it.
	DoorSocketInContainer = "/run/youeye/spine.sock"
)

// DataRoot is the host's data folder; tests replace it.
var DataRoot = "/var/lib/youeye"

func readSmall(path string, limit int64) ([]byte, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, fmt.Errorf("%s is not a small regular file", path)
	}
	raw := make([]byte, info.Size())
	if _, err := file.ReadAt(raw, 0); err != nil && info.Size() > 0 {
		return nil, err
	}
	return raw, nil
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// ServiceTokenPath is the token the Control Panel shows YouEye ID's internal
// API (/internal/v1): Spine makes it, the Control Panel reads it in its data
// folder, and youeye-id gets a copy (identityhost.ServiceTokenFile).
func ServiceTokenPath(dataRoot string) string {
	return filepath.Join(dataRoot, "config", "identity-service-token")
}

// AppPasswordPath is the password of youeye_id_app, YouEye ID's runtime login
// on its own database, which the Control Panel makes beside the platform one
// (control-panel src/lib/postgres/identity-database.ts).
func AppPasswordPath(dataRoot string) string {
	return filepath.Join(dataRoot, "postgres", ".youeye_id_app_password")
}

// OwnerPasswordPath is the password of youeye_id_owner, the login that owns YouEye ID's schema; only the Control
// Panel uses it (its schema step, backups and restores, the copy).
func OwnerPasswordPath(dataRoot string) string {
	return filepath.Join(dataRoot, "postgres", ".youeye_id_owner_password")
}

// ServiceToken reads the internal API's token, making it the first time.
func ServiceToken(dataRoot string) (string, error) {
	path := ServiceTokenPath(dataRoot)
	raw, err := readSmall(path, 4096)
	if err == nil {
		if token := strings.TrimSpace(string(raw)); validToken(token) {
			return token, nil
		}
		return "", fmt.Errorf("YouEye ID's service token is not readable")
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf)
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return "", err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0600)
	if errors.Is(err, os.ErrExist) {
		return ServiceToken(dataRoot)
	}
	if err != nil {
		return "", err
	}
	if _, err := file.WriteString(token + "\n"); err != nil {
		file.Close()
		os.Remove(path)
		return "", err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		os.Remove(path)
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	return token, syncDir(filepath.Dir(path))
}

func validToken(token string) bool {
	if len(token) != 64 {
		return false
	}
	_, err := hex.DecodeString(token)
	return err == nil
}
