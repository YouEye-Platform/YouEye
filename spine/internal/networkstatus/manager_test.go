package networkstatus

import (
	"encoding/json"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type testAddress string

func (value testAddress) Network() string { return "ip+net" }
func (value testAddress) String() string  { return string(value) }

func TestStatusReturnsSafeEthernetStateAndCurrentIPv4(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "network-profile.json"), []byte(`{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "network-status.json"), []byte(`{"schema":"youeye.bootstrap-network.v1","phase":"ready","interface":"ens18","kind":"ethernet","ipv4_mode":"dhcp","attempt":1,"percent":100,"updated_at":"2026-08-16T00:00:00Z"}`), 0600); err != nil {
		t.Fatal(err)
	}
	manager := &Manager{Root: root, Addresses: func(name string) ([]net.Addr, error) {
		if name != "ens18" {
			t.Fatalf("unexpected adapter %q", name)
		}
		return []net.Addr{testAddress("169.254.1.2/16"), testAddress("192.0.2.10/24")}, nil
	}}
	status, err := manager.Status()
	if err != nil {
		t.Fatal(err)
	}
	if status.Phase != "ready" || status.Adapter != "ens18" || status.IPv4Address != "192.0.2.10" || status.WiFiSupported || !status.CanConfigureLocal {
		t.Fatalf("unexpected host network status: %+v", status)
	}
}

func TestStatusRejectsWiFiProfile(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "network-profile.json"), []byte(`{"schema":"youeye.network-profile.v1","id":"primary","kind":"wifi","ipv4":{"mode":"dhcp"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Manager{Root: root}).Status(); err == nil {
		t.Fatal("unsupported Wi-Fi profile was exposed as valid")
	}
}

func TestStatusShowsLiveSettingSavedSettingAndChange(t *testing.T) {
	root := t.TempDir()
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(root, "network-profile.json"), `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"static","address":"192.0.2.50/24","gateway":"192.0.2.1","dns":["192.0.2.53"]}}`)
	write(filepath.Join(root, "network-status.json"), `{"schema":"youeye.bootstrap-network.v1","phase":"ready","interface":"ens18","kind":"ethernet","ipv4_mode":"static","attempt":1,"percent":100,"updated_at":"2026-08-16T00:00:00Z"}`)
	write(filepath.Join(root, "network-change.json"), `{"schema":"youeye.network-change.v1","id":"netchange-1","phase":"waiting_keep","requested":{"mode":"static","address":"192.0.2.50/24","gateway":"192.0.2.1","dns":"192.0.2.53"},"previous":{"mode":"dhcp"},"keep_by":"2026-08-16T00:05:00Z","started_at":"2026-08-16T00:00:00Z","updated_at":"2026-08-16T00:00:00Z","absent_files":["last-good-profile.json"]}`)
	routes := filepath.Join(root, "route")
	write(routes, "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"+
		"incusbr0\t00000000\t0A01A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"+
		"ens18\t000200C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"+
		"ens18\t00000000\t010200C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n")
	resolv := filepath.Join(root, "resolv.conf")
	write(resolv, "nameserver 127.0.0.53\nnameserver fe80::1%ens18\nnameserver 192.0.2.53\n")
	manager := &Manager{Root: root, RouteFile: routes, ResolvFile: resolv, Addresses: func(string) ([]net.Addr, error) {
		return []net.Addr{testAddress("192.0.2.50/24")}, nil
	}}
	status, err := manager.Status()
	if err != nil {
		t.Fatal(err)
	}
	if status.IPv4Address != "192.0.2.50" || status.IPv4Prefix != 24 || status.IPv4Gateway != "192.0.2.1" || status.IPv4DNS != "192.0.2.53" {
		t.Fatalf("live setting: %+v", status)
	}
	if status.SavedIPv4 == nil || status.SavedIPv4.Mode != "static" || status.SavedIPv4.Address != "192.0.2.50/24" || status.SavedIPv4.DNS != "192.0.2.53" {
		t.Fatalf("saved setting: %+v", status.SavedIPv4)
	}
	if status.Change == nil || status.Change.Phase != "waiting_keep" || status.Change.AbsentFiles != nil {
		t.Fatalf("change: %+v", status.Change)
	}
}

func TestWiFiStatusAcrossSlotsAndNewLease(t *testing.T) {
	root := t.TempDir()
	for file, body := range map[string]string{
		"network-profile.json": `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:01","ipv4":{"mode":"dhcp"}}`,
		"network-status.json":  `{"schema":"youeye.bootstrap-network.v1","phase":"ready","interface":"eth0","kind":"ethernet","ipv4_mode":"dhcp","attempt":1,"percent":100}`,
		"wifi.json":            `{"schema":"youeye.wifi.v1","adapter_mac":"02:00:00:00:00:02","ssid":"Garden","password":"fixture-only"}`,
		"route":                "Iface Destination Gateway\nwlan1 00000000 010200C0\n",
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var lease string
	m := Manager{Root: root, RouteFile: root + "/route", Addresses: func(name string) ([]net.Addr, error) {
		if name == "eth0" {
			return []net.Addr{testAddress("192.0.2.10/24")}, nil
		}
		if lease == "" {
			return nil, nil
		}
		return []net.Addr{testAddress(lease + "/24")}, nil
	}}
	for _, supported := range []bool{false, true, true, false} {
		m.Radio = nil
		if supported {
			m.Radio = func(mac string) wifi.Result {
				if mac != "" && mac != "02:00:00:00:00:02" {
					t.Fatal("wrong MAC")
				}
				return wifi.Result{Adapter: "wlan1", State: "ready"}
			}
		}
		lease = ""
		status, err := m.Status()
		if err != nil {
			t.Fatal(err)
		}
		if !supported {
			if status.Kind != "ethernet" || status.WiFiSupported || status.IPv4Address != "192.0.2.10" {
				t.Fatal("fallback")
			}
			continue
		}
		if status.Phase != "needs_attention" {
			t.Fatal("no lease")
		}
		for _, lease = range []string{"192.0.2.20", "192.0.2.30"} {
			status, err = m.Status()
			if err != nil || status.Phase != "ready" || status.IPv4Address != lease || status.Kind != "wifi" || status.SSID != "Garden" {
				t.Fatal("wireless lease")
			}
			raw, _ := json.Marshal(status)
			if strings.Contains(string(raw), "fixture-only") {
				t.Fatal("secret in status")
			}
		}
	}
}
