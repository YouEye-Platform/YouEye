package corepart

import (
	"path/filepath"
	"testing"
)

// The Control Panel takes Spine's locks with the host's flock: mounted read-only at its own path, and never made as a
// folder.
func TestControlSpecMountsTheHostFlock(t *testing.T) {
	spec := ControlSpec(Image{Fingerprint: "f", Digest: "sha256:d"}, "10.0.0.16", "/run/spine.sock", 3000)
	device := spec.Devices["host-flock"]
	if device["type"] != "disk" || device["source"] != HostFlock || device["path"] != HostFlock || device["readonly"] != "true" {
		t.Fatalf("host-flock = %v", device)
	}
	saved := StateRoot
	StateRoot = filepath.Join(t.TempDir(), "core")
	defer func() { StateRoot = saved }()
	spec.Devices = map[string]map[string]string{"host-flock": device, "youeye-etc": readOnly(ControlEtc(), "/etc/youeye")}
	if err := EnsureFolders(spec); err != nil {
		t.Fatalf("EnsureFolders: %v", err)
	}
}

// The Control Panel refuses a host route view it could write, and every app network with it: the device is exactly
// its HOST_ROUTE_VIEW (lib/incus/app-network.ts; control-panel/tests/host-route-view.spec.ts compares the two).
func TestControlSpecHostRouteViewIsReadOnly(t *testing.T) {
	spec := ControlSpec(Image{Fingerprint: "f", Digest: "sha256:d"}, "10.0.0.16", "/run/spine.sock", 3000)
	want := map[string]string{"type": "disk", "source": "/proc/net/route", "path": "/host/proc/net/route", "readonly": "true"}
	got := spec.Devices["youeye-host-ipv4-routes"]
	if len(got) != len(want) {
		t.Fatalf("youeye-host-ipv4-routes = %v, want %v", got, want)
	}
	for key, value := range want {
		if got[key] != value {
			t.Fatalf("youeye-host-ipv4-routes = %v, want %v", got, want)
		}
	}
}
