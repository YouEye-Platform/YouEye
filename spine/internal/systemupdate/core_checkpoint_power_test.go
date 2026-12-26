package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// unfinishedAppStarts writes the install records of apps whose last start ended with an error.
func unfinishedAppStarts(t *testing.T, data string, apps ...string) {
	t.Helper()
	for _, app := range apps {
		body := `{"appId":"` + app + `","containers":[{"containerName":"app-` + app + `"}],"lifecycleOperation":{"state":"partial"}}`
		if err := atomicWrite(filepath.Join(data, "app-"+app, "install.json"), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCoreHealthPowerPreservesStoppedGuestsAndNeverRepeatsUncertainStarts(t *testing.T) {
	for _, recovery := range []bool{false, true} {
		for _, mode := range []string{"normal", "lost-after", "lost-before", "lost-between"} {
			t.Run(fmt.Sprint(recovery)+mode, func(t *testing.T) {
				ctx := context.Background()
				m, _, target := coreJournalFixture(t)
				j := prepareCoreFixture(t, m, target)
				for i := range j.Steps {
					j.Steps[i].State = "succeeded"
					j.Steps[i].Evidence = "fixture"
					if j.Steps[i].Name == "authenticated-health" {
						j.Steps[i].State = "started"
						j.Steps[i].Evidence = ""
					}
				}
				j.Phase = "applying"
				phase := "captured"
				if recovery {
					j.Phase = "recovering"
					phase = "paired-restored"
					for _, name := range coreRecoveryNames(j) {
						step := CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "succeeded", Evidence: "fixture"}
						if name == "recovery-health" {
							step.State = "started"
							step.Evidence = ""
						}
						j.RecoverySteps = append(j.RecoverySteps, step)
					}
				}
				if err := m.saveCore(&j); err != nil {
					t.Fatal(err)
				}
				data := t.TempDir()
				p := NativeCoreCheckpoint{Root: m.Root, DataRoot: data, MachineObservation: func() (CoreMachineIdentity, error) { return j.Previous.Machine, nil }}
				if err := (CoreLifecycleBarrier{Root: filepath.Join(data, "state", "app-updates")}).Begin(j); err != nil {
					t.Fatal(err)
				}
				type row struct {
					Name   string            `json:"name"`
					Status string            `json:"status"`
					Config map[string]string `json:"config"`
				}
				rows := map[string]*row{}
				starts := map[string]int{}
				interrupted := false
				inventory := CoreCheckpointInventory{RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256, Machine: j.Previous.Machine, Bridge: "incusbr0", IngressPorts: []uint16{80, 443}}
				unfinishedAppStarts(t, data, "memos", "notes")
				var err error
				if _, inventory.AppInventorySHA256, err = p.installedOwners(); err != nil {
					t.Fatal(err)
				}
				for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui", "youeye-postgres", "youeye-caddy", "youeye-pihole", "youeye-pointer", "app-memos", "app-notes"} {
					c := CoreCheckpointContainer{Name: name, UUID: "fixture-" + name, Running: name != "youeye-pointer" && name != "app-memos"}
					inventory.Containers = append(inventory.Containers, c)
					status := "Stopped"
					if name == "youeye-control" || name == "youeye-id" || name == "youeye-ui" || name == "youeye-postgres" {
						status = "Running"
					}
					rows[name] = &row{Name: name, Status: status, Config: map[string]string{"volatile.uuid": c.UUID, "user.youeye.core-request": j.RequestID, "boot.autostart": "false"}}
				}
				record := NativeCoreCheckpointRecord{Schema: "youeye.core-checkpoint.v1", Inventory: inventory, Phase: phase}
				if recovery {
					record.PowerRestores = []CorePowerRestore{{Name: "youeye-caddy", UUID: "fixture-youeye-caddy", State: "running"}}
				}
				if err := p.saveRecord(record); err != nil {
					t.Fatal(err)
				}
				p.Capture = func(_ context.Context, program string, args ...string) ([]byte, error) {
					if program != "incus" {
						t.Fatal("unexpected effect", program)
					}
					switch args[0] {
					case "list":
						list := []*row{}
						for _, r := range rows {
							list = append(list, r)
						}
						return json.Marshal(list)
					case "query":
						if args[1] == "/1.0/operations?recursion=1" {
							return []byte(coreProviderResponse(`{}`)), nil
						}
						name := strings.TrimPrefix(args[1], "/1.0/instances/")
						if mode == "lost-between" && name == "youeye-pihole" && starts["youeye-caddy"] == 1 && !interrupted {
							interrupted = true
							return nil, fmt.Errorf("fixture lost observation between durable starts")
						}
						return json.Marshal(rows[name])
					case "start":
						name := args[1]
						starts[name]++
						if name == "youeye-pointer" || name == "app-memos" {
							t.Fatal("originally stopped guest booted")
						}
						if mode != "lost-before" {
							rows[name].Status = "Running"
						}
						if mode != "normal" {
							return nil, fmt.Errorf("fixture lost start")
						}
						return nil, nil
					}
					t.Fatal("unexpected native power action", args)
					return nil, nil
				}
				err = p.PrepareHealth(ctx, j.RequestID, recovery, false)
				if (err != nil) != (mode == "lost-before" || mode == "lost-between") {
					t.Fatal(mode, err)
				}
				if mode == "lost-between" {
					if err = p.PrepareHealth(ctx, j.RequestID, recovery, true); err == nil || starts["youeye-pihole"] != 0 {
						t.Fatal("readback started a never-attempted container", err, starts)
					}
					if err = p.PrepareHealth(ctx, j.RequestID, recovery, false); err != nil || starts["youeye-pihole"] != 1 || starts["youeye-caddy"] != 1 {
						t.Fatal("explicit continuation failed or repeated a start", err, starts)
					}
				}
				err = p.PrepareHealth(ctx, j.RequestID, recovery, true)
				if (err != nil) != (mode == "lost-before") || starts["youeye-pointer"] != 0 ||
					(mode != "lost-before" && starts["youeye-caddy"] != 1) || (mode == "lost-before" && len(starts) != 1) {
					t.Fatal("power effect replayed or uncertainty accepted", err, starts)
				}
				// Two apps whose last start ended with an error: the one that ran runs again, the other stays off.
				if mode != "lost-before" && (starts["app-notes"] != 1 || rows["app-notes"].Status != "Running" || rows["app-memos"].Status != "Stopped") {
					t.Fatal("an app with an unfinished start is not as it was before the update", starts)
				}
				if rows["youeye-caddy"].Config["user.youeye.core-request"] != j.RequestID || rows["youeye-caddy"].Config["boot.autostart"] != "false" {
					t.Fatal("health startup released maintenance")
				}
			})
		}
	}
}

func TestCoreRecoveryObservesOldHostDNSWithoutInventingAStart(t *testing.T) {
	for _, mode := range []string{"recovered-dns", "forward", "host-not-recovered", "no-host-transition", "other-container", "originally-stopped", "foreign-owner", "changed-uuid", "changed-autostart", "observe-without-receipt"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			m, _, target := coreJournalFixture(t)
			if mode != "no-host-transition" {
				// A host part change (not Spine, which applies without a restart).
				for i := range target.Members {
					if target.Members[i].Role == "system-root" {
						target.Members[i].Artifact.SHA256 = strings.Repeat("f", 64)
					}
				}
			}
			j := prepareCoreFixture(t, m, target)
			j.Phase = "recovering"
			for _, name := range coreRecoveryNames(j) {
				s := CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "succeeded", Evidence: "fixture"}
				if name == "recovery-health" {
					s.State, s.Evidence = "started", ""
				}
				j.RecoverySteps = append(j.RecoverySteps, s)
			}
			recovery, phase := true, "paired-restored"
			if mode == "forward" {
				recovery, phase, j.Phase, j.RecoverySteps = false, "captured", "applying", nil
				for i := range j.Steps {
					if j.Steps[i].Name == "authenticated-health" {
						j.Steps[i].State = "started"
					} else if j.Steps[i].Name != "commit-host" {
						j.Steps[i].State, j.Steps[i].Evidence = "succeeded", "fixture"
					}
				}
			}
			if mode == "host-not-recovered" {
				// A valid graph whose host action is still running cannot admit health.
				for i := range j.RecoverySteps {
					if j.RecoverySteps[i].Name == "recovery-host" {
						j.RecoverySteps[i].State, j.RecoverySteps[i].Evidence = "started", ""
					} else if j.RecoverySteps[i].Name == "recovery-health" {
						j.RecoverySteps[i].State = "pending"
					}
				}
			}
			if err := m.saveCore(&j); err != nil {
				t.Fatal(err)
			}
			if _, err := m.Read(); err != nil {
				t.Fatal("invalid power fixture", err)
			}
			data := t.TempDir()
			p := NativeCoreCheckpoint{Root: m.Root, DataRoot: data, MachineObservation: func() (CoreMachineIdentity, error) { return j.Previous.Machine, nil }}
			if err := (CoreLifecycleBarrier{Root: filepath.Join(data, "state", "app-updates")}).Begin(j); err != nil {
				t.Fatal(err)
			}
			name := "youeye-pihole"
			if mode == "other-container" {
				name = "app-example"
			}
			c := CoreCheckpointContainer{Name: name, UUID: "fixture-dns", Running: mode != "originally-stopped"}
			inventory := CoreCheckpointInventory{RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256, Machine: j.Previous.Machine, Bridge: "incusbr0", IngressPorts: []uint16{80, 443}, Containers: []CoreCheckpointContainer{c}}
			_, inventory.AppInventorySHA256, _ = p.installedOwners()
			record := NativeCoreCheckpointRecord{Schema: "youeye.core-checkpoint.v1", Inventory: inventory, Phase: phase}
			if err := p.saveRecord(record); err != nil {
				t.Fatal(err)
			}
			config := map[string]string{"volatile.uuid": c.UUID, "user.youeye.core-request": j.RequestID, "boot.autostart": "false"}
			switch mode {
			case "foreign-owner":
				config["user.youeye.core-request"] = "another-request"
			case "changed-uuid":
				config["volatile.uuid"] = "replacement"
			case "changed-autostart":
				config["boot.autostart"] = "true"
			}
			row := map[string]any{"name": name, "status": "Running", "config": config}
			p.Capture = func(_ context.Context, program string, args ...string) ([]byte, error) {
				if program != "incus" {
					t.Fatalf("unexpected command: %s", program)
				}
				if args[0] == "list" {
					return json.Marshal([]any{row})
				}
				if args[0] == "query" {
					if args[1] == "/1.0/operations?recursion=1" {
						return []byte(coreProviderResponse(`{}`)), nil
					}
					return json.Marshal(row)
				}
				t.Fatalf("observation must not start, stop or modify a container: %v", args)
				return nil, nil
			}
			err := p.PrepareHealth(ctx, j.RequestID, recovery, mode == "observe-without-receipt")
			if mode != "recovered-dns" {
				if err == nil {
					t.Fatal("unowned or unverified running instance accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			got, err := p.Read(j)
			if err != nil || len(got.RecoveryPowerRestores) != 1 || got.RecoveryPowerRestores[0].State != "observed-running" {
				t.Fatalf("missing truthful observation: %+v, %v", got.RecoveryPowerRestores, err)
			}
			if err := p.PrepareHealth(ctx, j.RequestID, true, true); err != nil {
				t.Fatal("retained observation did not reconcile", err)
			}
		})
	}
}

// Health of an update with no host part starts only the fenced containers that ran at the checkpoint. Kept ones
// get no start intent, no start and no hold check: a kept app that stopped by itself stays stopped. A record an
// earlier Spine wrote (no `kept`) brings everything back as before.
func TestCoreHealthPowerLeavesKeptContainersAlone(t *testing.T) {
	for _, recovery := range []bool{false, true} {
		for _, legacy := range []bool{false, true} {
			t.Run(fmt.Sprintf("recovery=%v/legacy=%v", recovery, legacy), func(t *testing.T) {
				ctx := context.Background()
				m, j := keptJournal(t, "service")
				b := newKeptBox(t)
				if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
					t.Fatal(err)
				}
				p := b.checkpoint(m, j)
				record := b.keptFenced(t, p, j, legacy)
				dnsStarts := 0
				p.StartKeptDNS = func(context.Context) error {
					dnsStarts++
					b.rows["youeye-pihole"].Status = "Running"
					return nil
				}
				if !legacy {
					b.rows["app-notes"].Status = "Stopped" // a kept app stopped by itself during the update
					b.rows["app-paused"].Status = "Error"  // and one failed to start by itself
					// The box restarted (a power cut): Pi-hole, whose start belongs to the host-IP check that waits
					// for the update, is stopped. Health needs DNS: it is started the way that check does.
					b.rows["youeye-pihole"].Status = "Stopped"
				}
				b.rows["youeye-control"].Status, b.rows["youeye-id"].Status, b.rows["youeye-ui"].Status = "Running", "Running", "Running" // the apply steps
				record.Phase = "captured"
				keptSteps(j.Steps, "authenticated-health")
				if recovery {
					record.Phase = "paired-restored"
					j.Phase = "recovering"
					for _, name := range coreRecoveryNames(j) {
						j.RecoverySteps = append(j.RecoverySteps, CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "pending"})
					}
					keptSteps(j.RecoverySteps, "recovery-health")
				}
				if err := m.saveCore(&j); err != nil {
					t.Fatal(err)
				}
				if err := p.saveRecord(record); err != nil {
					t.Fatal(err)
				}
				configs := map[string]int{}
				for name, n := range b.configs {
					configs[name] = n
				}
				if err := p.PrepareHealth(ctx, j.RequestID, recovery, false); err != nil {
					t.Fatal(err)
				}
				if !legacy {
					b.rows["youeye-pihole"].Status = "Stopped" // power lost again during the health step
				}
				if err := p.PrepareHealth(ctx, j.RequestID, recovery, true); err != nil {
					t.Fatal("observation after health power", err)
				}
				if want := map[bool]int{false: 2, true: 0}[legacy]; dnsStarts != want || b.rows["youeye-pihole"].Status != "Running" {
					t.Fatalf("kept Pi-hole: %d starts (want %d), %s", dnsStarts, want, b.rows["youeye-pihole"].Status)
				}
				after, err := p.Read(j)
				if err != nil {
					t.Fatal(err)
				}
				restores := after.PowerRestores
				if recovery {
					restores = after.RecoveryPowerRestores
				}
				intents := map[string]bool{}
				for _, r := range restores {
					intents[r.Name] = true
				}
				for name, kept := range keptExpectation() {
					kept = kept && !legacy
					row := b.rows[name]
					if b.configs[name] != configs[name] {
						t.Fatal("health changed a setting", name)
					}
					switch {
					case name == "youeye-control" || name == "youeye-id" || name == "youeye-ui" || name == "youeye-postgres":
						if b.starts[name] != 0 {
							t.Fatal("health started a core service", name)
						}
					case kept:
						if b.starts[name] != 0 || intents[name] || row.Config["user.youeye.core-request"] != "" {
							t.Fatalf("%s: health touched a kept container: starts=%d intent=%v", name, b.starts[name], intents[name])
						}
						if (row.Status == "Running") != (name != "app-notes" && name != "app-paused") {
							t.Fatalf("%s: kept container power changed: %s", name, row.Status)
						}
					default:
						ran := name != "app-paused"
						if ran != (b.starts[name] == 1) || ran != intents[name] || (row.Status == "Running") != ran || row.Config["user.youeye.core-request"] != j.RequestID {
							t.Fatalf("%s: fenced container: starts=%d intent=%v %s %v", name, b.starts[name], intents[name], row.Status, row.Config)
						}
					}
				}
				// A start intent for a kept container is not one this Spine could have written.
				if !legacy {
					forged := after
					forged.PowerRestores = append(forged.PowerRestores, CorePowerRestore{Name: "app-photos", UUID: "fixture-app-photos", State: "running"})
					forged.RecoveryPowerRestores = append(forged.RecoveryPowerRestores, CorePowerRestore{Name: "app-photos", UUID: "fixture-app-photos", State: "running"})
					if err = p.saveRecord(forged); err != nil {
						t.Fatal(err)
					}
					if err = p.PrepareHealth(ctx, j.RequestID, recovery, true); err == nil {
						t.Fatal("accepted a start intent for a kept container")
					}
				}
			})
		}
	}
}

func TestCoreHealthPowerKeptPihole(t *testing.T) {
	for _, tc := range []struct {
		name        string
		ranAtStart  bool
		hook        error
		wantStarts  int
		wantFailure string
	}{
		{name: "stopped when the update began stays stopped", ranAtStart: false},
		{name: "a start that fails fails the step", ranAtStart: true, hook: errors.New("no address"), wantStarts: 1, wantFailure: "kept DNS container could not be started"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			m, j := keptJournal(t, "service")
			b := newKeptBox(t)
			if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
				t.Fatal(err)
			}
			p := b.checkpoint(m, j)
			record := b.keptFenced(t, p, j, false)
			starts := 0
			p.StartKeptDNS = func(context.Context) error { starts++; return tc.hook }
			b.rows["youeye-pihole"].Status = "Stopped"
			b.rows["youeye-control"].Status, b.rows["youeye-id"].Status, b.rows["youeye-ui"].Status = "Running", "Running", "Running"
			record.Phase = "captured"
			keptSteps(j.Steps, "authenticated-health")
			if err := m.saveCore(&j); err != nil {
				t.Fatal(err)
			}
			found := false
			for i, c := range record.Inventory.Containers {
				if c.Name == "youeye-pihole" {
					found = c.Kept && c.Running
					record.Inventory.Containers[i].Running = tc.ranAtStart
				}
			}
			if !found {
				t.Fatal("fixture: a kept running Pi-hole expected")
			}
			if err := p.saveRecord(record); err != nil {
				t.Fatal(err)
			}
			err := p.PrepareHealth(ctx, j.RequestID, false, false)
			if tc.wantFailure == "" && err != nil || tc.wantFailure != "" && (err == nil || !strings.Contains(err.Error(), tc.wantFailure)) {
				t.Fatalf("health power: %v (want %q)", err, tc.wantFailure)
			}
			if starts != tc.wantStarts {
				t.Fatalf("%d Pi-hole starts, want %d", starts, tc.wantStarts)
			}
		})
	}
}
