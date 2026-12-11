package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestCoreProviderFenceRejectsLiveUnknownAndMalformedOperations(t *testing.T) {
	for _, test := range []struct {
		raw string
		ok  bool
	}{
		{`{}`, true},
		{`{"success":[{"id":"old","class":"task","status_code":200}]}`, true},
		{`{"failure":[{"id":"old","class":"websocket","status_code":400}]}`, true},
		{`{"cancelled":[{"id":"old","class":"task","status_code":401}]}`, true},
		{`{"running":[{"id":"enrollment","class":"token","status_code":103}]}`, true},
		{`{"running":[{"id":"writer","class":"websocket","status_code":103}]}`, false},
		{`{"cancelling":[{"id":"writer","class":"task","status_code":104}]}`, false},
		{`{"success":[{"id":"writer","class":"unknown","status_code":200}]}`, false},
		{`{"success":[{"id":"writer","class":"task","status_code":999}]}`, false},
		{`null`, false},
		{`{"success":[{"id":"same","class":"task","status_code":200},{"id":"same","class":"task","status_code":200}]}`, false},
		{`{"running":[{"class":"task","status_code":200}]}`, false},
	} {
		p := NativeCoreCheckpoint{Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
			if program != "incus" || strings.Join(args, " ") != "query /1.0/operations?recursion=1 --raw" {
				t.Fatal("unexpected provider effect")
			}
			return []byte(coreProviderResponse(test.raw)), nil
		}}
		if err := p.requireProviderSettled(context.Background()); (err == nil) != test.ok {
			t.Fatal(test.raw, err)
		}
	}
}

func TestCoreProviderFenceRequiresSuccessfulRawEnvelope(t *testing.T) {
	for _, raw := range []string{"", `null`, `{}`, `{"type":"sync","status_code":200,"metadata":{}}`, `{"type":"error","status_code":200,"error_code":0,"metadata":{}}`, `{"type":"sync","status_code":500,"error_code":0,"metadata":{}}`, `{"type":"sync","status_code":200,"error_code":403,"metadata":{}}`, `{"type":"sync","status_code":200,"error_code":0,"error":"failed","metadata":{}}`, coreProviderResponse(`null`), coreProviderResponse(`[]`), coreProviderResponse(`{`)} {
		p := NativeCoreCheckpoint{Capture: func(context.Context, string, ...string) ([]byte, error) { return []byte(raw), nil }}
		if p.requireProviderSettled(context.Background()) == nil {
			t.Fatalf("accepted malformed/unsuccessful raw response %q", raw)
		}
	}
}

func TestCoreRecoveryFenceRequiresNativeProviderAndDatabaseSettlement(t *testing.T) {
	p, j := abortedCheckpointFixture(t)
	j.RecoverySteps[0].State, j.RecoverySteps[0].Evidence = "started", ""
	for i := 1; i < len(j.RecoverySteps); i++ {
		j.RecoverySteps[i].State, j.RecoverySteps[i].Evidence = "pending", ""
	}
	if err := (CoreManager{Root: p.Root}).saveCore(&j); err != nil {
		t.Fatal(err)
	}
	native := p.Capture
	providerRunning := true
	nftWrites := 0
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "nft" {
			if args[0] == "--json" {
				return []byte(`{"nftables":[]}`), nil
			}
			nftWrites++
			return nil, nil
		}
		if program == "incus" {
			if args[0] == "config" && args[1] == "set" {
				return nil, nil
			}
			if args[0] == "query" {
				if args[1] == "/1.0/operations?recursion=1" {
					if providerRunning {
						return []byte(coreProviderResponse(`{"running":[{"id":"remote-writer","class":"websocket","status_code":103}]}`)), nil
					}
					return []byte(coreProviderResponse(`{}`)), nil
				}
				for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui"} {
					if args[1] == "/1.0/instances/"+name {
						return json.Marshal(map[string]any{"status": "Stopped", "config": map[string]string{"volatile.uuid": "fixture-" + name}})
					}
				}
			}
		}
		return native(ctx, program, args...)
	}
	runner := CoreSystemdRunner{Root: p.Root, Executable: "/usr/local/bin/youeye", CgroupRoot: t.TempDir(), BootID: func() (string, error) { return "fixture-boot", nil }, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		if program != "systemctl" || len(args) != 3 || args[0] != "show" {
			return nil, fmt.Errorf("unexpected native effect")
		}
		return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
	}}
	if _, err := p.Fence(context.Background(), j.RequestID, runner); err == nil || nftWrites != 1 {
		t.Fatal("accepted live remote operation", err, nftWrites)
	}
	providerRunning = false
	evidence, err := p.Fence(context.Background(), j.RequestID, runner)
	if err != nil || !strings.Contains(evidence, "closed SQL writers") {
		t.Fatal(evidence, err)
	}
	record, err := p.Read(j)
	if err != nil || record.Phase != "files-captured" {
		t.Fatal("fence pretended to capture or restore", record.Phase, err)
	}
}

func coreProviderResponse(metadata string) string {
	return `{"type":"sync","status_code":200,"error_code":0,"error":"","metadata":` + metadata + `}`
}

// The recovery fence closes the same writers as the checkpoint. With a record, it follows the record's `kept`
// (none in a record an earlier Spine wrote). Without one (the request failed before its checkpoint saved anything),
// its own inventory keeps the same containers for an update with no host part and none for a host update.
func TestCoreRecoveryFenceLeavesKeptContainersRunning(t *testing.T) {
	for _, tc := range []struct {
		name, kind     string
		record, legacy bool
	}{
		{"record", "service", true, false},
		{"legacy record", "service", true, true},
		{"no record", "service", false, false},
		{"no record, spine", "spine", false, false},
		{"no record, host update", "host", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			m, j := keptJournal(t, tc.kind)
			b := newKeptBox(t)
			if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
				t.Fatal(err)
			}
			p := b.checkpoint(m, j)
			if tc.record {
				b.keptFenced(t, p, j, tc.legacy)
				b.boot() // a power cut, then recovery
			}
			j.Phase = "recovering"
			for _, name := range coreRecoveryNames(j) {
				j.RecoverySteps = append(j.RecoverySteps, CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "pending"})
			}
			keptSteps(j.RecoverySteps, "recovery-fence")
			if err := m.saveCore(&j); err != nil {
				t.Fatal(err)
			}
			runner := CoreSystemdRunner{Root: p.Root, Executable: "/usr/local/bin/youeye", CgroupRoot: t.TempDir(), BootID: func() (string, error) { return "fixture-boot", nil }, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
				if program != "systemctl" || len(args) != 3 || args[0] != "show" {
					return nil, fmt.Errorf("unexpected native effect")
				}
				return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
			}}
			if _, err := p.Fence(ctx, j.RequestID, runner); err != nil {
				t.Fatal(err)
			}
			record, err := p.Read(j)
			if err != nil {
				t.Fatal(err)
			}
			keepAny := tc.kind != "host" && !tc.legacy
			for _, c := range record.Inventory.Containers {
				want := keptExpectation()[c.Name] && keepAny
				row := b.rows[c.Name]
				if c.Kept != want {
					t.Fatalf("%s: kept=%v, want %v", c.Name, c.Kept, want)
				}
				if c.Name == "youeye-postgres" {
					continue
				}
				if want {
					if row.Config["user.youeye.core-request"] != "" || b.stops[c.Name] != 0 {
						t.Fatalf("%s: the fence touched a kept container", c.Name)
					}
					// After the boot, Pi-hole waits for Spine; the others came back by their own autostart.
					running := c.Name != "app-paused" && !(tc.record && c.Name == "youeye-pihole")
					if (row.Status == "Running") != running {
						t.Fatalf("%s: kept container is %s", c.Name, row.Status)
					}
					continue
				}
				if row.Status != "Stopped" || row.Config["user.youeye.core-request"] != j.RequestID || row.Config["boot.autostart"] != "false" {
					t.Fatalf("%s: the fence left a writer open: %s %v", c.Name, row.Status, row.Config)
				}
			}
		})
	}
}
