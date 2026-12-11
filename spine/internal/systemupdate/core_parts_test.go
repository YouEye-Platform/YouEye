package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// useCoreFolders points the core parts' host folders into a test's own folder.
func useCoreFolders(t *testing.T) {
	t.Helper()
	root := t.TempDir()
	state, data := corepart.StateRoot, corepart.DataRoot
	corepart.StateRoot, corepart.DataRoot = filepath.Join(root, "state"), filepath.Join(root, "data")
	t.Cleanup(func() { corepart.StateRoot, corepart.DataRoot = state, data })
}

// coreCheckpointFixture is a request in its checkpoint step with the record quiesced: the three core parts held
// and stopped, the shared PostgreSQL running.
func coreCheckpointFixture(t *testing.T) (NativeCoreCheckpoint, CoreJournal) {
	t.Helper()
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	j.Phase = "applying"
	j.Steps[0].State = "succeeded"
	j.Steps[0].Evidence = "verified members"
	for i := range j.Steps {
		if j.Steps[i].Name == "checkpoint" {
			j.Steps[i].State = "started"
		}
	}
	if err := m.saveCore(&j); err != nil {
		t.Fatal(err)
	}
	data := t.TempDir()
	if err := (CoreLifecycleBarrier{Root: filepath.Join(data, "state", "app-updates")}).Begin(j); err != nil {
		t.Fatal(err)
	}
	p := NativeCoreCheckpoint{Root: m.Root, DataRoot: data, MachineObservation: func() (CoreMachineIdentity, error) { return j.Previous.Machine, nil }}
	inventory := CoreCheckpointInventory{RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256, Machine: j.Previous.Machine, Bridge: "incusbr0", IngressPorts: []uint16{443}}
	for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui", "youeye-postgres"} {
		inventory.Containers = append(inventory.Containers, CoreCheckpointContainer{Name: name, UUID: "fixture-" + name})
	}
	if err := p.saveRecord(NativeCoreCheckpointRecord{Schema: "youeye.core-checkpoint.v1", Inventory: inventory, Phase: "quiesced"}); err != nil {
		t.Fatal(err)
	}
	p.Capture = func(_ context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "list" {
			rows := []map[string]any{}
			for _, c := range inventory.Containers {
				status := "Stopped"
				if c.Name == "youeye-postgres" {
					status = "Running"
				}
				rows = append(rows, map[string]any{"name": c.Name, "status": status, "config": map[string]string{corepart.KeyIdentity: c.UUID, "boot.autostart": "false", "user.youeye.core-request": j.RequestID}, "expanded_devices": map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}}})
			}
			return json.Marshal(rows)
		}
		return nil, fmt.Errorf("unexpected fixture operation")
	}
	return p, j
}
