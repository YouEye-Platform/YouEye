package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

func TestNativeCoreQuiesceRetainsIntentAndReconcilesWithoutRestartingWriters(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	data := t.TempDir()
	meta := filepath.Join(data, "app-notes", "install.json")
	if err := atomicWrite(meta, []byte(`{"appId":"notes","containers":[{"containerName":"app-notes"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	barrier := CoreLifecycleBarrier{Root: filepath.Join(data, "state", "app-updates")}
	if err := barrier.Begin(j); err != nil {
		t.Fatal(err)
	}
	type instance struct {
		Name            string                       `json:"name"`
		Status          string                       `json:"status"`
		Config          map[string]string            `json:"config"`
		ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
	}
	rows := map[string]*instance{}
	for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui", "youeye-caddy", "youeye-pihole", "youeye-postgres", "app-notes"} {
		status, autostart := "Running", "true"
		if name == "app-notes" {
			status, autostart = "Stopped", "false"
		}
		rows[name] = &instance{ExpandedDevices: map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}}, Name: name, Status: status, Config: map[string]string{"volatile.uuid": "fixture-" + name, "boot.autostart": autostart}}
	}
	stops, holds, effects := 0, 0, 0
	p := NativeCoreCheckpoint{Root: m.Root, DataRoot: data, StatePath: filepath.Join(data, "state.json"), Bridge: "incusbr0", IngressPorts: []uint16{80, 443, 3000, 3001}, MachineObservation: func() (CoreMachineIdentity, error) { return j.Previous.Machine, nil }}
	p.Capture = func(_ context.Context, program string, args ...string) ([]byte, error) {
		switch program {
		case "zfs":
			return []byte("pool/data\t" + data), nil
		case "nft":
			if args[0] == "--json" {
				return []byte(`{"nftables":[]}`), nil
			}
			effects++
			raw, err := os.ReadFile(args[1])
			if err != nil {
				return nil, err
			}
			if !strings.Contains(string(raw), "tcp dport { 80, 443, 3000, 3001 } drop") {
				t.Fatal("missing ingress closure")
			}
			return nil, nil
		case "incus":
			switch args[0] {
			case "list":
				var list []*instance
				for _, r := range rows {
					list = append(list, r)
				}
				return json.Marshal(list)
			case "query":
				return json.Marshal(rows[strings.TrimPrefix(args[1], "/1.0/instances/")])
			case "config":
				effects++
				rows[args[2]].Config[args[3]] = args[4]
				return nil, nil
			case "stop":
				effects++
				if rows[args[1]].Status != "Running" {
					t.Fatal("repeated stop or changed original stopped intent")
				}
				rows[args[1]].Status = "Stopped"
				stops++
				return nil, nil
			case "exec":
				if rows[args[1]].Status != "Running" {
					t.Fatal("executed code in stopped container")
				}
				if args[1] != "youeye-postgres" {
					effects++
					if strings.Contains(strings.Join(args, " "), "core-update-hold.json") {
						holds++
					}
					return nil, nil
				}
				query := args[len(args)-1]
				if strings.Contains(query, "pg_stat_activity") {
					return []byte("0"), nil
				}
				if strings.Contains(query, "pg_database_size") {
					return []byte(`[{"name":"youeye","owner":"youeye","size_bytes":1000},{"name":"youeye_ui","owner":"youeye","size_bytes":1000}]`), nil
				}
				if strings.Contains(query, "FROM pg_tables") {
					return []byte(`[]`), nil
				}
				return []byte("unchanged security fixture"), nil
			}
		}
		return nil, fmt.Errorf("unexpected native fixture command")
	}
	if _, err := p.Quiesce(context.Background(), j); err == nil || effects != 0 {
		t.Fatal("quiesced without active coordinator step", effects, err)
	}
	j.Phase = "applying"
	j.Steps[0].State = "succeeded"
	j.Steps[0].Evidence = "verified members"
	j.Steps[1].State = "started"
	if err := m.saveCore(&j); err != nil {
		t.Fatal(err)
	}
	// An update with no host part leaves Caddy and Pi-hole running: only the Control Panel, YouEye ID and the UI stop here
	// (app-notes, with no databaseMode, is fenced but was stopped already).
	record, err := p.Quiesce(context.Background(), j)
	// Nothing is written into a core container: the label and boot.autostart are the hold.
	if err != nil || record.Phase != "quiesced" || stops != 3 || holds != 0 {
		t.Fatal(record.Phase, stops, holds, err)
	}
	for _, c := range record.Inventory.Containers {
		if c.Name == "app-notes" && (c.Running || c.Autostart == nil || *c.Autostart != "false") {
			t.Fatal("lost original app stopped intent")
		}
	}
	again, err := p.Quiesce(context.Background(), j)
	if err != nil || again.Phase != "quiesced" || stops != 3 || holds != 0 {
		t.Fatal("quiesce replay restarted/re-stopped writers", stops, holds, err)
	}
	before := effects
	p.MachineObservation = func() (CoreMachineIdentity, error) {
		machine := j.Previous.Machine
		machine.ParentDiskID = "another-disk"
		return machine, nil
	}
	if _, err := p.Quiesce(context.Background(), j); err == nil || effects != before {
		t.Fatal("effects continued on another machine", effects, before, err)
	}
}

func TestCoreIngressRefusesForeignMaintenanceTable(t *testing.T) {
	p := NativeCoreCheckpoint{Root: t.TempDir(), Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		if program != "nft" || args[0] != "--json" {
			t.Fatal("mutated foreign ingress")
		}
		return []byte(`{"nftables":[{"table":{"family":"inet","name":"youeye_core_gate","comment":"foreign-owner"}}]}`), nil
	}}
	if err := p.CloseIngress(context.Background(), CoreCheckpointInventory{RequestID: "request", ManifestSHA256: strings.Repeat("a", 64), Bridge: "incusbr0", IngressPorts: []uint16{80}}); err == nil {
		t.Fatal("adopted foreign table")
	}
}

// keptBox is a fake appliance for the checkpoint of an update with no host part: the platform containers, Pointer,
// and apps of each databaseMode. It records every effect per container.
type keptRow struct {
	Name            string                       `json:"name"`
	Status          string                       `json:"status"`
	Config          map[string]string            `json:"config"`
	ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
	Devices         map[string]map[string]string `json:"devices"`
}

type keptBox struct {
	t       *testing.T
	data    string
	rows    map[string]*keptRow
	stops   map[string]int
	starts  map[string]int
	configs map[string]int
	holds   map[string]int
	zfs     map[string]string // snapshot name -> guid and owner
	zholds  map[string]bool
}

// keptApps: app id -> install.json fields beside appId/containers, and its containers.
var keptApps = []struct {
	id         string
	fields     string
	containers []string
	running    bool
	kept       bool
}{
	{"notes", `"databaseMode":"none"`, []string{"app-notes"}, true, true},
	{"photos", `"databaseMode":"own"`, []string{"app-photos", "app-photos-db"}, true, true},
	{"paused", `"databaseMode":"none"`, []string{"app-paused"}, false, true},
	{"memos", `"databaseMode":"shared","databaseName":"memos","databaseUser":"memos"`, []string{"app-memos"}, true, false},
	{"legacy", ``, []string{"app-legacy"}, true, false},
	{"leftover", `"databaseMode":"none","databaseName":"leftover"`, []string{"app-leftover"}, true, false},
	{"runner", `"databaseMode":"none","execSidecars":["worker"]`, []string{"app-runner", "app-runner-worker"}, true, false},
}

// keptExpectation: which containers an update with no host part keeps (true) and fences (false).
func keptExpectation() map[string]bool {
	want := map[string]bool{"youeye-control": false, "youeye-id": false, "youeye-ui": false, "youeye-postgres": false, "youeye-pointer": false, "youeye-caddy": true, "youeye-pihole": true}
	for _, app := range keptApps {
		for _, c := range app.containers {
			want[c] = app.kept
		}
	}
	return want
}

func newKeptBox(t *testing.T) *keptBox {
	t.Helper()
	b := &keptBox{t: t, data: t.TempDir(), rows: map[string]*keptRow{}, stops: map[string]int{}, starts: map[string]int{}, configs: map[string]int{}, holds: map[string]int{}, zfs: map[string]string{}, zholds: map[string]bool{}}
	if err := os.MkdirAll(filepath.Join(b.data, "control"), 0700); err != nil {
		t.Fatal(err)
	}
	add := func(name string, running bool, autostart string) {
		status := "Stopped"
		if running {
			status = "Running"
		}
		row := &keptRow{Name: name, Status: status, Config: map[string]string{"volatile.uuid": "fixture-" + name}, ExpandedDevices: map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}}}
		if autostart != "" {
			row.Config["boot.autostart"] = autostart
		}
		if name == "youeye-pihole" {
			row.Devices = map[string]map[string]string{"proxy0": {"type": "proxy", "listen": "tcp:192.0.2.10:53", "connect": "tcp:127.0.0.1:53"}, "proxy1": {"type": "proxy", "listen": "udp:192.0.2.10:53", "connect": "udp:127.0.0.1:53"}}
		}
		b.rows[name] = row
	}
	for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui", "youeye-postgres", "youeye-caddy", "youeye-pointer"} {
		add(name, true, "true")
	}
	add("youeye-pihole", true, "false") // Spine starts Pi-hole itself at boot
	for _, app := range keptApps {
		containers := []string{}
		for _, c := range app.containers {
			containers = append(containers, `{"containerName":"`+c+`"}`)
			autostart := "true"
			if !app.running {
				autostart = "false"
			}
			add(c, app.running, autostart)
		}
		fields := app.fields
		if fields != "" {
			fields += ","
		}
		meta := `{"appId":"` + app.id + `",` + fields + `"containers":[` + strings.Join(containers, ",") + `]}`
		if err := atomicWrite(filepath.Join(b.data, "app-"+app.id, "install.json"), []byte(meta), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return b
}

// boot is a power cut: every container stops, then Incus starts those whose boot.autostart is true.
func (b *keptBox) boot() {
	for _, r := range b.rows {
		r.Status = "Stopped"
		if r.Config["boot.autostart"] == "true" {
			r.Status = "Running"
		}
	}
}

func (b *keptBox) checkpoint(m CoreManager, j CoreJournal) NativeCoreCheckpoint {
	return NativeCoreCheckpoint{Root: m.Root, DataRoot: b.data, StatePath: filepath.Join(b.data, "state.json"), Bridge: "incusbr0", IngressPorts: []uint16{80, 443, 3000, 3001}, MachineObservation: func() (CoreMachineIdentity, error) { return j.Previous.Machine, nil }, Capture: b.capture}
}

func (b *keptBox) capture(_ context.Context, program string, args ...string) ([]byte, error) {
	t := b.t
	switch program {
	case "nft":
		if args[0] == "--json" {
			return []byte(`{"nftables":[]}`), nil
		}
		return nil, nil
	case "zfs":
		switch args[0] {
		case "list":
			if strings.Contains(strings.Join(args, " "), "snapshot") {
				lines := []string{}
				for name, guid := range b.zfs {
					lines = append(lines, name+"\t"+guid)
				}
				return []byte(strings.Join(lines, "\n")), nil
			}
			return []byte("pool/data\t" + b.data), nil
		case "snapshot":
			b.zfs[args[len(args)-1]] = fmt.Sprint(len(b.zfs)+1) + "\t" + strings.TrimPrefix(args[2], "org.youeye:core-request=")
			return nil, nil
		case "holds":
			if b.zholds[args[2]] {
				parts := strings.SplitN(args[2], "@", 2)
				return []byte(args[2] + "\t" + parts[1] + "\tnow"), nil
			}
			return nil, nil
		case "hold":
			b.zholds[args[2]] = true
			return nil, nil
		}
	case "incus":
		switch args[0] {
		case "list":
			list := []*keptRow{}
			for _, r := range b.rows {
				list = append(list, r)
			}
			return json.Marshal(list)
		case "query":
			if args[1] == "/1.0/operations?recursion=1" {
				return []byte(coreProviderResponse(`{}`)), nil
			}
			return json.Marshal(b.rows[strings.TrimPrefix(args[1], "/1.0/instances/")])
		case "config":
			name := args[2]
			b.configs[name]++
			if args[1] == "set" {
				b.rows[name].Config[args[3]] = args[4]
			} else {
				delete(b.rows[name].Config, args[3])
			}
			return nil, nil
		case "stop":
			if b.rows[args[1]].Status != "Running" {
				t.Fatal("stopped a stopped container", args[1])
			}
			b.stops[args[1]]++
			b.rows[args[1]].Status = "Stopped"
			return nil, nil
		case "start":
			b.starts[args[1]]++
			b.rows[args[1]].Status = "Running"
			return nil, nil
		case "exec":
			if b.rows[args[1]].Status != "Running" {
				t.Fatal("executed code in a stopped container", args[1])
			}
			if args[1] != "youeye-postgres" {
				if strings.Contains(strings.Join(args, " "), "core-update-hold.json") {
					b.holds[args[1]]++
				}
				return nil, nil
			}
			query := args[len(args)-1]
			if strings.Contains(query, "pg_stat_activity") {
				return []byte("0"), nil
			}
			if strings.Contains(query, "pg_database_size") {
				return []byte(`[{"name":"youeye","owner":"youeye","size_bytes":1000},{"name":"youeye_ui","owner":"youeye","size_bytes":1000}]`), nil
			}
			if strings.Contains(query, "FROM pg_tables") {
				return []byte(`[]`), nil
			}
			return []byte("unchanged security fixture"), nil
		}
	}
	return nil, fmt.Errorf("unexpected native fixture command %s %v", program, args)
}

// keptJournal prepares an update of the given kind with its checkpoint step started.
func keptJournal(t *testing.T, kind string) (CoreManager, CoreJournal) {
	t.Helper()
	m, _, target := coreJournalFixture(t)
	for i := range target.Members {
		if (kind == "spine" && target.Members[i].Role == "spine") || (kind == "host" && target.Members[i].Role == "system-root") {
			target.Members[i].Artifact.SHA256 = strings.Repeat("f", 64)
		}
	}
	j := prepareCoreFixture(t, m, target)
	if j.RestartRequired != (kind == "host") || j.SpineChanged != (kind == "spine") {
		t.Fatal("fixture update kind", kind, j.RestartRequired, j.SpineChanged)
	}
	j.Phase, j.ActivationRequested = "applying", kind == "host"
	for i := range j.Steps {
		if j.Steps[i].Name == "checkpoint" {
			j.Steps[i].State = "started"
			break
		}
		j.Steps[i].State, j.Steps[i].Evidence = "succeeded", "fixture"
	}
	if err := m.saveCore(&j); err != nil {
		t.Fatal(err)
	}
	return m, j
}

// assertKept checks the box after writer closure: kept containers untouched, fenced ones held and stopped.
func (b *keptBox) assertKept(t *testing.T, record NativeCoreCheckpointRecord, keepAny bool) {
	t.Helper()
	want := keptExpectation()
	if len(record.Inventory.Containers) != len(want) {
		t.Fatal("inventory size", len(record.Inventory.Containers))
	}
	for _, c := range record.Inventory.Containers {
		kept := want[c.Name] && keepAny
		row := b.rows[c.Name]
		if c.Kept != kept {
			t.Fatalf("%s: kept=%v, want %v", c.Name, c.Kept, kept)
		}
		switch {
		case c.Name == "youeye-postgres":
			if row.Status != "Running" || b.configs[c.Name] != 0 {
				t.Fatal("shared PostgreSQL was touched")
			}
		case kept:
			original := "true"
			if c.Name == "youeye-pihole" || c.Name == "app-paused" {
				original = "false"
			}
			if b.configs[c.Name] != 0 || b.stops[c.Name] != 0 || b.holds[c.Name] != 0 || row.Config["user.youeye.core-request"] != "" || row.Config["boot.autostart"] != original {
				t.Fatalf("%s: kept container was touched: configs=%d stops=%d %v", c.Name, b.configs[c.Name], b.stops[c.Name], row.Config)
			}
			if (row.Status == "Running") != (c.Name != "app-paused") {
				t.Fatalf("%s: kept container power changed: %s", c.Name, row.Status)
			}
		default:
			if row.Status != "Stopped" || row.Config["user.youeye.core-request"] != record.Inventory.RequestID || row.Config["boot.autostart"] != "false" {
				t.Fatalf("%s: fenced container not held: %s %v", c.Name, row.Status, row.Config)
			}
			if c.Running && b.stops[c.Name] != 1 {
				t.Fatalf("%s: stops=%d", c.Name, b.stops[c.Name])
			}
		}
	}
}

func TestCoreQuiesceKeepsAppsCaddyAndPiholeRunningWithoutAHostPart(t *testing.T) {
	for _, kind := range []string{"service", "spine", "host"} {
		t.Run(kind, func(t *testing.T) {
			m, j := keptJournal(t, kind)
			b := newKeptBox(t)
			if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
				t.Fatal(err)
			}
			p := b.checkpoint(m, j)
			record, err := p.Quiesce(context.Background(), j)
			if err != nil || record.Phase != "quiesced" {
				t.Fatal(record.Phase, err)
			}
			b.assertKept(t, record, kind != "host")
			if len(b.holds) != 0 || b.stops["youeye-control"] != 1 || b.stops["youeye-id"] != 1 || b.stops["youeye-ui"] != 1 {
				t.Fatal("core parts not stopped, or a hold written into one", b.stops, b.holds)
			}
			// The record freezes the decision: the retained file names exactly the kept containers.
			raw, err := os.ReadFile(p.recordPath(j.RequestID))
			if err != nil {
				t.Fatal(err)
			}
			if kept := strings.Count(string(raw), `"kept":true`); (kind == "host") != (kept == 0) || (kind != "host" && kept != 6) {
				t.Fatal("kept containers in the record", kept)
			}
			// A replay changes nothing.
			again, err := p.Quiesce(context.Background(), j)
			if err != nil || again.Phase != "quiesced" {
				t.Fatal(err)
			}
			b.assertKept(t, again, kind != "host")
		})
	}
}

// A power cut after writer closure: the kept apps and Caddy come back by their own autostart, Pi-hole (Spine starts
// it) and the fenced containers stay stopped. The resumed checkpoint accepts the kept ones running and never touches
// them; a fenced container that runs again is refused as before.
func TestCoreResumedCheckpointAcceptsKeptContainersRunningAfterABoot(t *testing.T) {
	m, j := keptJournal(t, "service")
	b := newKeptBox(t)
	if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
		t.Fatal(err)
	}
	p := b.checkpoint(m, j)
	record, err := p.Quiesce(context.Background(), j)
	if err != nil {
		t.Fatal(err)
	}
	b.boot()
	for name, kept := range keptExpectation() {
		running := b.rows[name].Status == "Running"
		if want := (kept && name != "youeye-pihole" && name != "app-paused") || name == "youeye-postgres"; running != want {
			t.Fatalf("%s after boot: running=%v", name, running)
		}
	}
	b.rows["youeye-pihole"].Status = "Running" // Spine's host-IP check, or not: both are accepted
	record, err = p.Quiesce(context.Background(), j)
	if err != nil || record.Phase != "quiesced" {
		t.Fatal("resumed quiesce refused kept containers running", err)
	}
	for name, kept := range keptExpectation() {
		if kept && (b.stops[name] != 0 || b.configs[name] != 0) {
			t.Fatal("resumed quiesce touched a kept container", name)
		}
	}
	record.Phase = "quiesced"
	if err = p.saveRecord(record); err != nil {
		t.Fatal(err)
	}
	record, err = p.CaptureFiles(context.Background(), j)
	if err != nil || record.Phase != "files-captured" {
		t.Fatal("file capture refused kept containers running", err)
	}
	b.rows["app-notes"].Status = "Stopped" // a kept app may stop by itself
	if err = p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"Stopping", "Error", "Frozen"} { // or be caught on its way, or fail by itself
		b.rows["app-photos-db"].Status = state
		if err = p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
			t.Fatal("a kept container in state", state, err)
		}
		b.rows["youeye-pointer"].Status = state // a fenced one may not
		if err = p.verifyContainerIdentities(context.Background(), record.Inventory, true); err == nil {
			t.Fatal("accepted a fenced container in state", state)
		}
		b.rows["youeye-pointer"].Status = "Stopped"
	}
	b.rows["app-photos-db"].Status = "Running"
	b.rows["app-memos"].Status = "Running" // a fenced one may not run
	if err = p.verifyContainerIdentities(context.Background(), record.Inventory, true); err == nil {
		t.Fatal("accepted a fenced app running during the checkpoint")
	}
	b.rows["app-memos"].Status = "Stopped"
	b.rows["app-notes"].Config["user.youeye.core-request"] = j.RequestID // a kept container never carries the hold
	if err = p.verifyContainerIdentities(context.Background(), record.Inventory, false); err == nil {
		t.Fatal("accepted a hold on a kept container")
	}
	delete(b.rows["app-notes"].Config, "user.youeye.core-request")
	b.rows["app-photos"].Config["volatile.uuid"] = "replaced" // identity still counts
	if err = p.verifyContainerIdentities(context.Background(), record.Inventory, false); err == nil {
		t.Fatal("accepted a replaced kept container")
	}
}

// keptFenced freezes the box's inventory for j and closes its writers, as the checkpoint does. legacy strips `kept`
// first: a record an earlier Spine wrote, which fences every container.
func (b *keptBox) keptFenced(t *testing.T, p NativeCoreCheckpoint, j CoreJournal, legacy bool) NativeCoreCheckpointRecord {
	t.Helper()
	ctx := context.Background()
	inventory, err := p.Inspect(ctx, j)
	if err != nil {
		t.Fatal(err)
	}
	if legacy {
		for i := range inventory.Containers {
			inventory.Containers[i].Kept = false
		}
	}
	record := NativeCoreCheckpointRecord{Schema: "youeye.core-checkpoint.v1", Inventory: inventory, Phase: "prepared"}
	if err = p.saveRecord(record); err != nil {
		t.Fatal(err)
	}
	if legacy {
		raw, _ := os.ReadFile(p.recordPath(j.RequestID))
		if strings.Contains(string(raw), `"kept"`) {
			t.Fatal("a record without kept containers names the field")
		}
	}
	if err = p.closeCheckpointWriters(ctx, j, inventory); err != nil {
		t.Fatal(err)
	}
	return record
}

// keptSteps marks every step before name succeeded and name started.
func keptSteps(steps []CoreStep, name string) {
	for i := range steps {
		steps[i].State, steps[i].Evidence = "succeeded", "fixture"
		if steps[i].Name == name {
			steps[i].State, steps[i].Evidence = "started", ""
			return
		}
	}
}

// YouEye AI's old container, left stopped by an update of it the Control Panel has not settled yet, does not refuse a
// System update: the checkpoint leaves it where it is, out of its inventory. Running, it is refused by name.
func TestCoreCheckpointLeavesAStoppedPointerPreviousAlone(t *testing.T) {
	m, j := keptJournal(t, "service")
	b := newKeptBox(t)
	if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
		t.Fatal(err)
	}
	p := b.checkpoint(m, j)
	previous := func(status string) {
		b.rows[pointerPrevious] = &keptRow{Name: pointerPrevious, Status: status,
			Config:          map[string]string{"volatile.uuid": "fixture-old-pointer", "boot.autostart": "false", "user.youeye.held-autostart": "true"},
			ExpandedDevices: map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}}}
	}
	// Running, it is a writer nobody accounts for: refused, by name.
	previous("Running")
	if _, err := p.Inspect(context.Background(), j); err == nil || !strings.Contains(err.Error(), pointerPrevious) {
		t.Fatal("a running old YouEye AI container was admitted, or not named", err)
	}
	// Another part's leftover is still foreign.
	delete(b.rows, pointerPrevious)
	b.rows["youeye-pihole-previous"] = &keptRow{Name: "youeye-pihole-previous", Status: "Stopped", Config: map[string]string{"volatile.uuid": "fixture-x"}}
	if _, err := p.Inspect(context.Background(), j); err == nil {
		t.Fatal("a foreign -previous container was admitted")
	}
	delete(b.rows, "youeye-pihole-previous")

	previous("Stopped")
	record, err := p.Quiesce(context.Background(), j)
	if err != nil || record.Phase != "quiesced" {
		t.Fatal(record.Phase, err)
	}
	for _, c := range record.Inventory.Containers {
		if c.Name == pointerPrevious {
			t.Fatal("the old YouEye AI container is in the checkpoint inventory")
		}
	}
	if b.stops[pointerPrevious] != 0 || b.starts[pointerPrevious] != 0 || b.configs[pointerPrevious] != 0 || b.holds[pointerPrevious] != 0 {
		t.Fatal("the checkpoint touched the old YouEye AI container")
	}
	if err := p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
		t.Fatal("writer closure refused the stopped old YouEye AI container", err)
	}
	// Gone meanwhile (the Control Panel settled it): still the same writers.
	delete(b.rows, pointerPrevious)
	if err := p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
		t.Fatal(err)
	}
}

// youeye-api's old container, kept stopped as youeye-api-previous by a replacement of it Spine has not settled yet
// (Spine stopped midway, or giving it back failed and is tried again in a few minutes), does not refuse a System
// update either: it holds no state of its own, and the new one (if made) carries its identity. Whether a new
// youeye-api stands beside it or not, the checkpoint leaves it where it is; running, it is refused by name.
func TestCoreCheckpointLeavesAStoppedAgentServerPreviousAlone(t *testing.T) {
	agentPrevious := corepart.AgentServer + corepart.PreviousSuffix
	for _, beside := range []string{"", "Running", "Stopped"} {
		t.Run("new youeye-api "+map[string]string{"": "not made", "Running": "running", "Stopped": "stopped"}[beside], func(t *testing.T) {
			m, j := keptJournal(t, "service")
			b := newKeptBox(t)
			if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
				t.Fatal(err)
			}
			if beside != "" {
				b.rows[corepart.AgentServer] = &keptRow{Name: corepart.AgentServer, Status: beside,
					Config:          map[string]string{"volatile.uuid": "fixture-new-api", "boot.autostart": "true"},
					ExpandedDevices: map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}}}
			}
			p := b.checkpoint(m, j)
			previous := func(status string) {
				b.rows[agentPrevious] = &keptRow{Name: agentPrevious, Status: status,
					Config:          map[string]string{"volatile.uuid": "fixture-old-api", "boot.autostart": "false", "user.youeye.held-autostart": "true"},
					ExpandedDevices: map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}}}
			}
			previous("Stopped")
			if _, err := p.Inspect(context.Background(), j); err != nil {
				t.Fatal("a stopped old youeye-api container refused the checkpoint:", err)
			}
			previous("Running")
			if _, err := p.Inspect(context.Background(), j); err == nil || !strings.Contains(err.Error(), agentPrevious) {
				t.Fatal("a running old youeye-api container was admitted, or not named", err)
			}
			// Drive's keeper replaces youeye-drive without keeping the old one: a youeye-drive-previous is foreign.
			delete(b.rows, agentPrevious)
			b.rows["youeye-drive-previous"] = &keptRow{Name: "youeye-drive-previous", Status: "Stopped", Config: map[string]string{"volatile.uuid": "fixture-x"}}
			if _, err := p.Inspect(context.Background(), j); err == nil {
				t.Fatal("a foreign -previous container was admitted")
			}
			delete(b.rows, "youeye-drive-previous")

			previous("Stopped")
			record, err := p.Quiesce(context.Background(), j)
			if err != nil || record.Phase != "quiesced" {
				t.Fatal(record.Phase, err)
			}
			for _, c := range record.Inventory.Containers {
				if c.Name == agentPrevious {
					t.Fatal("the old youeye-api container is in the checkpoint inventory")
				}
			}
			if b.stops[agentPrevious] != 0 || b.starts[agentPrevious] != 0 || b.configs[agentPrevious] != 0 || b.holds[agentPrevious] != 0 {
				t.Fatal("the checkpoint touched the old youeye-api container")
			}
			if err := p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
				t.Fatal("writer closure refused the stopped old youeye-api container", err)
			}
			// Gone meanwhile: still the same writers; back again, stopped: still accepted, running: refused.
			delete(b.rows, agentPrevious)
			if err := p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
				t.Fatal(err)
			}
			previous("Stopped")
			if err := p.verifyContainerIdentities(context.Background(), record.Inventory, true); err != nil {
				t.Fatal("writer closure refused a stopped old youeye-api container", err)
			}
			previous("Running")
			if err := p.verifyContainerIdentities(context.Background(), record.Inventory, true); err == nil {
				t.Fatal("writer closure accepted a running old youeye-api container")
			}
		})
	}
}
