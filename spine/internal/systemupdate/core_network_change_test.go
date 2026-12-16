package systemupdate

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
)

// A System update is not staged while a change of the box's network setting
// waits to be kept or undone: the update binds to the box's address.
func TestCorePrepareRefusesWhileNetworkChangeIsPending(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	root := t.TempDir()
	previous := NetworkChangeRoot
	NetworkChangeRoot = root
	t.Cleanup(func() { NetworkChangeRoot = previous })
	record := filepath.Join(root, "network-change.json")
	if err := os.WriteFile(record, []byte(`{"schema":"youeye.network-change.v1","id":"netchange-1","phase":"waiting_keep"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareRelease(m, "next", renamed(target, "0.5.40", 400)); !errors.Is(err, networkchange.ErrPending) {
		t.Fatalf("staged while a network change waits: %v", err)
	}
	if _, err := m.Read(); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused stage left a journal: %v", err)
	}
	if err := os.WriteFile(record, []byte(`{"schema":"youeye.network-change.v1","id":"netchange-1","phase":"kept"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareRelease(m, "next", renamed(target, "0.5.40", 400)); err != nil {
		t.Fatalf("a kept change still refuses: %v", err)
	}
}
