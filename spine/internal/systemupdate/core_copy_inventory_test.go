package systemupdate

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

func TestIndependentCopyRefusesExternalBacking(t *testing.T) {
	devices := map[string]map[string]string{"root": {"type": "disk", "path": "/", "pool": "default"}, "eth0": {"type": "nic", "network": "youeye0"}, "data": {"type": "disk", "source": "/var/lib/youeye/app-notes", "path": "/data"}}
	raw := func() []byte {
		b, _ := json.Marshal([]any{map[string]any{"name": "app-notes", "expanded_devices": devices}})
		return b
	}
	if err := validateCopyContainerDevices(raw(), "/var/lib/youeye"); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []map[string]string{{"type": "disk", "path": "/data", "source": "/mnt/remote"}, {"type": "disk", "path": "/data", "source": "/var/lib/youeye/../foreign"}, {"type": "disk", "path": "/data", "pool": "remote", "source": "data"}, {"type": "nic", "nictype": "physical", "parent": "eth1"}, {"type": "unix-char", "path": "/dev/tpm0"}} {
		previous := devices["data"]
		devices["data"] = bad
		if err := validateCopyContainerDevices(raw(), "/var/lib/youeye"); err == nil {
			t.Fatalf("accepted external device: %v", bad)
		}
		devices["data"] = previous
	}
	delete(devices, "root")
	if err := validateCopyContainerDevices(raw(), "/var/lib/youeye"); err == nil {
		t.Fatal("accepted missing root")
	}
}

func TestIndependentCopyProxyAndNetworkInventory(t *testing.T) {
	// The core parts as their specs make them: Spine's sockets, the tmpfs, the read-only folders on State.
	var rows []any
	for i, spec := range []corepart.Spec{
		corepart.ControlSpec(corepart.Image{}, "10.3.0.10", "/var/run/youeye/youeye.sock", 3000),
		corepart.IdentitySpec(corepart.Image{}, "10.3.0.11", "/var/run/youeye-id/spine.sock", "youeye-id"),
		corepart.UISpec(corepart.Image{}, "10.3.0.12"),
		corepart.APISpec(corepart.Image{}, "10.3.0.13", "ye-api"),
	} {
		devices := map[string]map[string]string{"root": {"type": "disk", "pool": "default", "path": "/"},
			"eth0": {"type": "nic", "network": "youeye0", "ipv4.address": fmt.Sprintf("10.3.0.1%d", i)}}
		for name, d := range spec.Devices {
			devices[name] = d
		}
		rows = append(rows, map[string]any{"name": spec.Name, "expanded_devices": devices})
	}
	raw, _ := json.Marshal(rows)
	if err := validateCopyContainerDevices(raw, "/var/lib/youeye"); err != nil {
		t.Fatal(err)
	}
	// The same devices on an app are refused: a socket proxy to the host, a folder outside Data.
	for _, d := range []map[string]string{
		{"type": "proxy", "bind": "container", "connect": "unix:/var/run/youeye/youeye.sock", "listen": "unix:/run/youeye/youeye.sock"},
		{"type": "disk", "source": "/var/lib/youeye-state/core/control/etc", "path": "/etc/youeye", "readonly": "true"},
		{"type": "disk", "source": corepart.APIEtc(), "path": "/etc/youeye-api", "readonly": "true"},
	} {
		app, _ := json.Marshal([]any{map[string]any{"name": "app-notes", "expanded_devices": map[string]map[string]string{"root": {"type": "disk", "pool": "default", "path": "/"}, "d": d}}})
		if validateCopyContainerDevices(app, "/var/lib/youeye") == nil {
			t.Fatalf("accepted a core part's device on an app: %v", d)
		}
	}
	if err := validateCopyNetworks(raw, []byte(`[{"name":"youeye0","type":"bridge","managed":true}]`)); err != nil {
		t.Fatal(err)
	}
	// youeye-api's folder or the app keys written, or another folder on youeye-api (on Data too), is refused.
	for _, d := range []map[string]string{
		{"type": "disk", "source": corepart.APIEtc(), "path": "/etc/youeye-api"},
		{"type": "disk", "source": corepart.VaultDir, "path": corepart.APIVault},
		{"type": "disk", "source": "/var/lib/youeye/apps", "path": corepart.APIVault, "readonly": "true"},
		{"type": "disk", "source": "/var/lib/youeye", "path": "/var/lib/youeye", "readonly": "true"},
		{"type": "disk", "source": corepart.IdentityEtc(), "path": "/etc/youeye-api", "readonly": "true"},
		{"type": "proxy", "bind": "container", "connect": "unix:/var/run/youeye/youeye.sock", "listen": "unix:/run/youeye/youeye.sock"},
	} {
		api, _ := json.Marshal([]any{map[string]any{"name": "youeye-api", "expanded_devices": map[string]map[string]string{"root": {"type": "disk", "pool": "default", "path": "/"}, "d": d}}})
		if validateCopyContainerDevices(api, "/var/lib/youeye") == nil {
			t.Fatalf("accepted on youeye-api: %v", d)
		}
	}
	for _, networks := range []string{`[]`, `[{"name":"youeye0","type":"physical","managed":true}]`, `[{"name":"youeye0","type":"bridge","managed":false}]`} {
		if validateCopyNetworks(raw, []byte(networks)) == nil {
			t.Fatal("accepted external network")
		}
	}
}
