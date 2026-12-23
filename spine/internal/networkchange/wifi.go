package networkchange

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

// An older slot can finish an interruption and replace both the change
// record and its snapshot directory. Keep the confirmed transport separate.
// Only a matching Keep commits the candidate. A null profile means Ethernet.
const wifiRollback = wifi.ProfileName + ".rollback"

// Older slots can replace network-change.json. Retain the change ID
// independently. It proves Keep only once the staged record has moved.
const wifiKeep = "wifi-keep"
const wifiStage = "wifi-keep.pending"

func (m *Manager) transportKept(id string) (bool, error) {
	data, err := os.ReadFile(filepath.Join(m.root(), wifiKeep))
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil || id == "" || string(data) != id {
		return false, err
	}
	_, err = os.Lstat(filepath.Join(m.root(), wifiStage))
	if os.IsNotExist(err) {
		return true, nil
	}
	return false, err
}

// One rename both publishes Keep to every slot and removes the pending
// marker. Until then even an interruption after writing the ID rolls back.
func (m *Manager) publishKeep(id string, raw []byte) error {
	// The running unit also observes and writes the final phase. Never
	// re-stage a decision already published by the confirming process.
	if kept, err := m.transportKept(id); err != nil || kept {
		return err
	}
	stage := filepath.Join(m.root(), wifiStage)
	if err := atomicWrite(stage, raw, 0600); err != nil {
		return err
	}
	if err := atomicWrite(filepath.Join(m.root(), wifiKeep), []byte(id), 0600); err != nil {
		return err
	}
	// Flush the stage and its ID before the commit point. After the
	// rename the new record is visible, so sync errors belong to the
	// retryable cleanup step, not to the decision.
	if err := m.syncTransport(); err != nil {
		return err
	}
	return os.Rename(stage, RecordPath(m.root()))
}

type transportSnapshot struct {
	ID      string          `json:"id"`
	Profile json.RawMessage `json:"profile"`
}

func (m *Manager) saveTransport(r Record) error {
	if !r.WiFi && !r.PreviousWiFi {
		return nil
	}
	snapshot := transportSnapshot{ID: r.ID}
	if r.PreviousWiFi {
		raw, err := os.ReadFile(filepath.Join(m.root(), wifi.ProfileName))
		if err != nil {
			return err
		}
		snapshot.Profile = raw
	}
	raw, err := json.Marshal(snapshot)
	if err != nil {
		return errors.New("cannot save previous Wi-Fi setting")
	}
	return atomicWrite(filepath.Join(m.root(), wifiRollback), raw, 0600)
}

func (m *Manager) restoreTransport(r Record) error {
	raw, err := os.ReadFile(filepath.Join(m.root(), wifiRollback))
	path := filepath.Join(m.root(), wifi.ProfileName)
	if os.IsNotExist(err) {
		if Final(r.Phase) || !r.WiFi && !r.PreviousWiFi {
			return nil
		}
		// A pending change can still have its original snapshot in the
		// change directory. Never infer Ethernet from a missing file.
		if r.PreviousWiFi {
			saved, readErr := os.ReadFile(filepath.Join(m.root(), copiesName, wifi.ProfileName))
			if readErr != nil {
				return readErr
			}
			return atomicWrite(path, saved, 0600)
		}
		if slices.Contains(r.AbsentFiles, wifi.ProfileName) {
			return removeIfPresent(path)
		}
	}
	if err != nil {
		return err
	}
	var snapshot transportSnapshot
	if json.Unmarshal(raw, &snapshot) != nil || snapshot.ID == "" || len(snapshot.Profile) == 0 {
		return errors.New("unreadable Wi-Fi rollback file")
	}
	if snapshot.ID == r.ID && r.Phase == PhaseKept {
		return nil
	}
	if kept, err := m.transportKept(snapshot.ID); err != nil || kept {
		return err
	}
	if string(snapshot.Profile) == "null" {
		return removeIfPresent(path)
	}
	return atomicWrite(path, snapshot.Profile, 0600)
}

func removeIfPresent(path string) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (m *Manager) syncTransport() error {
	dir, err := os.Open(m.root())
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

// Called under the change lock. Leave any file we cannot remove visible to
// independent-copy admission. Never discard the rollback file while pending.
func (m *Manager) cleanTransport(final bool) error {
	if final {
		// Do not retire the rollback snapshot until Keep or the restoration
		// of the previous transport has reached disk.
		if err := m.syncTransport(); err != nil {
			return err
		}
	}
	for _, sub := range []string{"", copiesName} {
		dir := filepath.Join(m.root(), sub)
		entries, err := os.ReadDir(dir)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		for _, e := range entries {
			name := e.Name()
			if strings.HasPrefix(name, "."+wifi.ProfileName+".") || name == wifi.ProfileName+".tmp" ||
				final && (sub == copiesName && name == wifi.ProfileName || name == wifiRollback) {
				if err := os.Remove(filepath.Join(dir, name)); err != nil {
					return err
				}
			}
		}
	}
	// Remove an unpublished stage only after all rollback material has
	// been retired. Discard its ID first so cleanup cannot imply Keep.
	if final {
		stage := filepath.Join(m.root(), wifiStage)
		if _, err := os.Lstat(stage); err == nil {
			if err := removeIfPresent(filepath.Join(m.root(), wifiKeep)); err != nil {
				return err
			}
			return os.Remove(stage)
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

// Reconcile even if an older slot already marked the change undone.
func (m *Manager) reconcileTransport(r Record) error {
	if err := m.restoreTransport(r); err != nil {
		return err
	}
	return m.cleanTransport(true)
}

// Startup and the periodic guard also collect leftovers when a write stopped
// before publishing the first change record.
func (m *Manager) recoverTransport() error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	r, err := ReadRecord(m.root())
	if os.IsNotExist(err) || err == nil && Final(r.Phase) {
		return m.reconcileTransport(r)
	}
	if err != nil {
		return err
	}
	if m.UnitRunning != nil && m.UnitRunning() {
		return nil
	}
	return m.cleanTransport(false)
}
