package cmd

import (
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// YouEye ID runs in its own container that the Control Panel does not list among its apps; `youeye status` must not
// call it untracked. Every container in the Control Panel's list stays tracked too.
func TestTrackedContainerNamesHoldTheCoreContainers(t *testing.T) {
	apps := []interface{}{
		map[string]interface{}{"id": "caddy", "containers": []interface{}{map[string]interface{}{"name": "youeye-caddy"}}},
	}
	tracked := trackedContainerNames(apps)
	for _, name := range []string{corepart.Control, corepart.Identity, corepart.UI, "youeye-caddy"} {
		if !tracked[name] {
			t.Errorf("%s is not tracked", name)
		}
	}
	if tracked["app-other"] {
		t.Error("an unknown container is tracked")
	}
}

// youeye-api (AI agents' /mcp, which Spine makes) and youeye-drive (Drive, which the Control Panel's keeper makes)
// are the box's own system containers: `youeye app list`, `youeye container list` and `youeye status` must not call
// them untracked on every box that has them. A leftover of a replace (youeye-api-previous) is still shown.
func TestTrackedContainerNamesHoldTheAgentServerAndDrive(t *testing.T) {
	tracked := trackedContainerNames(nil)
	// Drive's name is written out on purpose: the test holds the container's real name, not the constant.
	for _, name := range []string{corepart.AgentServer, "youeye-drive"} {
		if !tracked[name] {
			t.Errorf("%s is called untracked", name)
		}
	}
	if tracked["youeye-api-previous"] || tracked["youeye-drive-previous"] {
		t.Error("a replace's leftover is hidden")
	}
}

func TestSystemContainersShowTheAgentServerAndDriveFromIncus(t *testing.T) {
	all := []incusContainer{
		{Name: "app-memos", Status: "running", IP: "10.10.0.20"},
		{Name: "youeye-drive", Status: "stopped"},
		{Name: "youeye-api-previous", Status: "stopped"},
		{Name: "youeye-api", Status: "running", IP: "10.10.0.9"},
		{Name: "youeye-control", Status: "running", IP: "10.10.0.2"},
	}
	got := systemContainers(all)
	want := []incusContainer{{Name: "youeye-api", Status: "running", IP: "10.10.0.9"}, {Name: "youeye-drive", Status: "stopped"}}
	if len(got) != len(want) {
		t.Fatalf("system containers %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("row %d: %v, want %v", i, got[i], want[i])
		}
	}
	if len(systemContainers(nil)) != 0 {
		t.Error("rows without Incus")
	}
}
