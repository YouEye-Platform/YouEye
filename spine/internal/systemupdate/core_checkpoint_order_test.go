package systemupdate

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func orderNames(containers []CoreCheckpointContainer) []string {
	names := make([]string, len(containers))
	for i, c := range containers {
		names[i] = c.Name
	}
	return names
}

func TestCoreStartOrderStartsDatabasesBeforeTheAppsThatUseThem(t *testing.T) {
	priorities := map[string]string{
		"app-immich":                  "10",
		"app-immich-machine-learning": "30",
		"app-immich-worker":           "20",
		"app-memos":                   "10",
		"youeye-caddy":                "90",
		"youeye-pointer":              "90",
		"youeye-postgres":             "100",
	}
	// The inventory is sorted by name, as Spine freezes it: app-immich before app-immich-postgres.
	containers := []CoreCheckpointContainer{}
	for _, name := range []string{"app-immich", "app-immich-machine-learning", "app-immich-postgres", "app-immich-redis",
		"app-immich-worker", "app-memos", "youeye-caddy", "youeye-control", "youeye-pihole", "youeye-pointer",
		"youeye-postgres", "youeye-ui"} {
		containers = append(containers, CoreCheckpointContainer{Name: name})
	}
	got := orderNames(coreStartOrder(containers, func(c CoreCheckpointContainer) map[string]string {
		if p, ok := priorities[c.Name]; ok {
			return map[string]string{"boot.autostart.priority": p}
		}
		return map[string]string{}
	}))
	want := []string{
		"youeye-control", "youeye-ui", // first, as before
		"app-immich-postgres", "app-immich-redis", "youeye-pihole", // no priority: Incus starts these first too
		"youeye-postgres",                // 100
		"youeye-caddy", "youeye-pointer", // 90, by name
		"app-immich-machine-learning", // 30
		"app-immich-worker",           // 20
		"app-immich", "app-memos",     // 10
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("start order\n got %v\nwant %v", got, want)
	}
	index := map[string]int{}
	for i, name := range got {
		index[name] = i
	}
	if index["app-immich-postgres"] > index["app-immich"] || index["youeye-postgres"] > index["app-memos"] {
		t.Fatalf("a database starts after its app: %v", got)
	}
}

func TestCoreStartOrderWithoutPrioritiesIsByName(t *testing.T) {
	// A box whose Control Panel has not written priorities yet (or a container Spine cannot read): by name, as before.
	containers := []CoreCheckpointContainer{{Name: "app-b"}, {Name: "youeye-ui"}, {Name: "app-a"}, {Name: "youeye-control"}}
	got := orderNames(coreStartOrder(containers, func(CoreCheckpointContainer) map[string]string { return nil }))
	if want := []string{"youeye-control", "youeye-ui", "app-a", "app-b"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	// A delay alone also puts a container in the ordered group (Incus does the same); a priority that is no number is 0.
	got = orderNames(coreStartOrder([]CoreCheckpointContainer{{Name: "a"}, {Name: "b"}, {Name: "c"}},
		func(c CoreCheckpointContainer) map[string]string {
			return map[string]map[string]string{"a": {"boot.autostart.delay": "3"}, "b": {}, "c": {"boot.autostart.priority": "x"}}[c.Name]
		}))
	if want := []string{"b", "a", "c"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestCoreStartCompletedPowerStartsInAutostartOrder(t *testing.T) {
	type row struct {
		Status string            `json:"status"`
		Config map[string]string `json:"config"`
	}
	rows := map[string]*row{}
	inventory := CoreCheckpointInventory{}
	for _, c := range []struct{ name, priority string }{
		{"app-immich", "10"}, {"app-immich-postgres", ""}, {"app-memos", "10"}, {"youeye-caddy", "90"},
		{"youeye-control", ""}, {"youeye-postgres", "100"}, {"youeye-ui", ""},
	} {
		config := map[string]string{"volatile.uuid": "uuid-" + c.name}
		if c.priority != "" {
			config["boot.autostart.priority"] = c.priority
		}
		rows[c.name] = &row{Status: "Stopped", Config: config}
		inventory.Containers = append(inventory.Containers, CoreCheckpointContainer{Name: c.name, UUID: "uuid-" + c.name, Running: true})
	}
	// A kept container is never started; one that did not run at the checkpoint neither.
	rows["app-kept"] = &row{Status: "Stopped", Config: map[string]string{"volatile.uuid": "uuid-app-kept"}}
	inventory.Containers = append(inventory.Containers, CoreCheckpointContainer{Name: "app-kept", UUID: "uuid-app-kept", Running: true, Kept: true})
	started := []string{}
	p := NativeCoreCheckpoint{Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "query" {
			return json.Marshal(rows[strings.TrimPrefix(args[1], "/1.0/instances/")])
		}
		if program == "incus" && args[0] == "start" {
			started = append(started, args[1])
			rows[args[1]].Status = "Running"
			return nil, nil
		}
		t.Fatalf("unexpected command %s %v", program, args)
		return nil, nil
	}}
	got, stopped, err := p.startCompletedPower(context.Background(), inventory)
	if err != nil || len(stopped) != 0 {
		t.Fatalf("start: %v %v", stopped, err)
	}
	want := []string{"youeye-control", "youeye-ui", "app-immich-postgres", "youeye-postgres", "youeye-caddy", "app-immich", "app-memos"}
	if !reflect.DeepEqual(started, want) || !reflect.DeepEqual(got, want) {
		t.Fatalf("started %v (reported %v), want %v", started, got, want)
	}
}
