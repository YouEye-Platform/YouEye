package corepart

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// A try (`youeye core try`, test boxes only) runs a part from a locally built image instead of the release's. The
// tried container carries KeyTry, and KeyTryMarker keeps the part's component marker as it was before the first try
// (a try writes its own, so the tried image's schema step runs); a later try carries it over. Replace keeps the
// release's container as <name>-previous, so the try is undone by Restore; one kept (committed) is undone by making
// the part from the release's image again. Whatever makes a part from the release (a deploy, the dashboard's restart
// after a sign-in change) undoes a try first (UndoTry).
const (
	// KeyTry marks a container made from a tried image.
	KeyTry = "user.youeye.core.try"
	// KeyTryMarker is the part's component marker before the first try ("" when it had none).
	KeyTryMarker = "user.youeye.core.try.marker"
)

// TryLockPath is held by a running `youeye core try` (and by the prune of finished updates while it commits).
var TryLockPath = "/run/youeye-core-try.lock"

// ErrTryRunning: a `youeye core try` holds TryLockPath.
var ErrTryRunning = errors.New("another youeye core try, or the prune of finished System updates, is running: try again in a moment")

// LockTry takes TryLockPath without waiting; ErrTryRunning when a try holds it.
func LockTry() (func(), error) {
	f, err := os.OpenFile(TryLockPath, os.O_CREATE|os.O_RDWR|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrTryRunning
		}
		return nil, err
	}
	return func() { f.Close() }, nil
}

// MarkerBackupPath keeps a part's marker while a try replaces the part, until the tried container (which keeps it in
// KeyTryMarker) is there: a try cut short in between writes it back from here.
func MarkerBackupPath(name string) string {
	if path := MarkerPath(name); path != "" {
		return path + ".before-try"
	}
	return ""
}

// TryImagePath names the image a running try loaded, until the try ended: one cut short leaves it, and the next
// command removes the image unless a container uses it.
func TryImagePath() string { return filepath.Join(StateRoot, "try-image") }

// Held is true for a container a replacement holds (its eth0 or autostart kept aside): one a replacement cut short
// left so does not start at boot and has no address until Restore releases it.
func Held(instance Instance) bool {
	_, nic := instance.Config[keyNIC]
	_, autostart := instance.Config[keyAutostart]
	return nic || autostart
}

// IsTry is true for a container made from a tried image.
func IsTry(instance Instance) bool { return instance.Config[KeyTry] == "true" }

// MarkerPath is a part's component marker (core-component.json) on the host; "" for YouEye ID, which has none.
func MarkerPath(name string) string {
	switch name {
	case Control:
		return filepath.Join(ControlEtc(), "core-component.json")
	case UI:
		return filepath.Join(UIEtc(), "core-component.json")
	}
	return ""
}

// UndoTry puts back what ran before a try of name: a pending try's container goes and the one it replaced gets its
// name back, stopped (the caller starts it, or makes the part again), and the marker kept by the try is written
// back. tried is false when name runs no tried image (nothing changed). stillTry is true when what is there now is
// itself a tried image (a try that was kept): the caller makes the part from the release's image. The images of the
// removed tried containers go when nothing else uses them.
func (p Parts) UndoTry(ctx context.Context, name string) (tried, stillTry bool, err error) {
	current, found, err := p.Inspect(ctx, name)
	if err != nil || !found || !IsTry(current) {
		return false, false, err
	}
	marker, hasMarker := current.Config[KeyTryMarker]
	if pending, err := p.Pending(ctx, name); err != nil {
		return true, false, err
	} else if pending {
		if err := p.Restore(ctx, name, false); err != nil {
			return true, false, err
		}
		if err := p.PruneImage(ctx, current.Config["volatile.base_image"]); err != nil {
			return true, false, err
		}
	}
	if path := MarkerPath(name); path != "" && hasMarker && marker != "" {
		if _, err := WriteFile(path, []byte(marker)); err != nil {
			return true, false, fmt.Errorf("write back %s's component marker: %w", name, err)
		}
	}
	now, found, err := p.Inspect(ctx, name)
	if err != nil {
		return true, false, err
	}
	if !found {
		return true, false, fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	return true, IsTry(now), nil
}
