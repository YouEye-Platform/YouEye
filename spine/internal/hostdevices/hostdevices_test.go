package hostdevices

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func write(t *testing.T, path, value string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(value+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func link(t *testing.T, target, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
}

// usbDevice lays out a device the way the kernel does: the real directory under /sys/devices, a link from
// /sys/bus/usb/devices.
func usbDevice(t *testing.T, sys, controller, name string, attrs map[string]string) string {
	t.Helper()
	real := filepath.Join(sys, "devices", controller, name)
	for key, value := range attrs {
		write(t, filepath.Join(real, key), value)
	}
	link(t, real, filepath.Join(sys, "bus", "usb", "devices", name))
	return real
}

func scratch(t *testing.T) (string, string) {
	root := t.TempDir()
	return filepath.Join(root, "sys"), filepath.Join(root, "dev")
}

func TestUSBListsDevicesWithTheirByIDSerialPortsAndSkipsHubs(t *testing.T) {
	sys, dev := scratch(t)
	// A root hub, an external hub, a CP210x Zigbee stick (ttyUSB below its interface), a CDC-ACM stick (the tty's
	// device is the interface) and a device with no serial port.
	usbDevice(t, sys, "pci0000:00/0000:00:14.0", "usb1", map[string]string{"idVendor": "1d6b", "idProduct": "0002", "bDeviceClass": "09"})
	usbDevice(t, sys, "pci0000:00/0000:00:14.0/usb1", "1-1", map[string]string{"idVendor": "05e3", "idProduct": "0610", "bDeviceClass": "09"})
	zigbee := usbDevice(t, sys, "pci0000:00/0000:00:14.0/usb1/1-1", "1-1.4", map[string]string{"idVendor": "10C4", "idProduct": "ea60",
		"bDeviceClass": "00", "manufacturer": "Silicon Labs", "product": "Sonoff Zigbee 3.0 USB Dongle Plus", "serial": "a1b2c3", "busnum": "1", "devnum": "5"})
	write(t, filepath.Join(zigbee, "1-1.4:1.0", "ttyUSB0", "dev"), "188:0")
	link(t, filepath.Join(zigbee, "1-1.4:1.0", "ttyUSB0"), filepath.Join(sys, "class", "tty", "ttyUSB0", "device"))
	acm := usbDevice(t, sys, "pci0000:00/0000:00:14.0/usb1", "1-2", map[string]string{"idVendor": "0525", "idProduct": "a4a7",
		"bDeviceClass": "02", "product": "Gadget Serial v2.4", "busnum": "1", "devnum": "6"})
	write(t, filepath.Join(acm, "1-2:1.0", "bInterfaceClass"), "02")
	link(t, filepath.Join(acm, "1-2:1.0"), filepath.Join(sys, "class", "tty", "ttyACM0", "device"))
	usbDevice(t, sys, "pci0000:00/0000:00:14.0/usb1", "1-3", map[string]string{"idVendor": "0627", "idProduct": "0001",
		"product": "USB Tablet", "busnum": "1", "devnum": "7"})
	// Interfaces are listed in /sys/bus/usb/devices too; they are not devices.
	link(t, filepath.Join(zigbee, "1-1.4:1.0"), filepath.Join(sys, "bus", "usb", "devices", "1-1.4:1.0"))
	link(t, "../../ttyUSB0", filepath.Join(dev, "serial", "by-id", "usb-Silicon_Labs_Sonoff_Zigbee_3.0_USB_Dongle_Plus_a1b2c3-if00-port0"))
	link(t, "../../ttyACM0", filepath.Join(dev, "serial", "by-id", "usb-Linux_Gadget_Serial_v2.4-if00"))
	// A by-id name of a tty no USB device owns, and a name with a space: neither is listed.
	link(t, "../../ttyS0", filepath.Join(dev, "serial", "by-id", "pci-serial"))
	link(t, "../../ttyUSB0", filepath.Join(dev, "serial", "by-id", "bad name"))

	list, err := (&Reader{SysRoot: sys, DevRoot: dev}).USB()
	if err != nil {
		t.Fatal(err)
	}
	want := []USBDevice{
		{ID: "1-1.4", VendorID: "10c4", ProductID: "ea60", Manufacturer: "Silicon Labs", Product: "Sonoff Zigbee 3.0 USB Dongle Plus",
			Serial: "a1b2c3", Bus: 1, Device: 5, SerialPorts: []string{"usb-Silicon_Labs_Sonoff_Zigbee_3.0_USB_Dongle_Plus_a1b2c3-if00-port0"}},
		{ID: "1-2", VendorID: "0525", ProductID: "a4a7", Product: "Gadget Serial v2.4", Bus: 1, Device: 6,
			SerialPorts: []string{"usb-Linux_Gadget_Serial_v2.4-if00"}},
		{ID: "1-3", VendorID: "0627", ProductID: "0001", Product: "USB Tablet", Bus: 1, Device: 7, SerialPorts: []string{}},
	}
	if list.Schema != USBSchema || !reflect.DeepEqual(list.Devices, want) {
		t.Fatalf("USB() = %+v\nwant %+v", list.Devices, want)
	}
}

func TestUSBWithoutAUSBBusIsAnEmptyList(t *testing.T) {
	sys, dev := scratch(t)
	list, err := (&Reader{SysRoot: sys, DevRoot: dev}).USB()
	if err != nil || list.Devices == nil || len(list.Devices) != 0 {
		t.Fatalf("USB() = %+v, %v", list, err)
	}
}

func lanReader(sys string, route string) *Reader {
	return &Reader{SysRoot: sys, Route: func(context.Context) ([]byte, error) { return []byte(route), nil },
		Addresses: func(context.Context) ([]byte, error) {
			return []byte(`[{"ifname":"lo","addr_info":[{"family":"inet","local":"127.0.0.1","prefixlen":8,"scope":"host"}]},` +
				`{"ifname":"enp1s0","addr_info":[{"family":"inet","local":"192.0.2.10","prefixlen":24,"scope":"global"}]},` +
				`{"ifname":"wlp2s0","addr_info":[{"family":"inet","local":"198.51.100.7","prefixlen":22,"scope":"global"}]}]`), nil
		}}
}

func TestLANNamesTheWiredInterfaceOfTheDefaultRoute(t *testing.T) {
	sys, _ := scratch(t)
	write(t, filepath.Join(sys, "class", "net", "enp1s0", "type"), "1")
	got := lanReader(sys, `[{"dst":"1.1.1.1","gateway":"192.0.2.1","dev":"enp1s0","prefsrc":"192.0.2.10"}]`).LAN()
	want := LANParent{Schema: LANSchema, Kind: "wired", Interface: "enp1s0", Address: "192.0.2.10", Gateway: "192.0.2.1", Prefix: 24}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("LAN() = %+v, want %+v", got, want)
	}
	// Without prefsrc the interface's own address is used, with its prefix.
	got = lanReader(sys, `[{"dst":"1.1.1.1","gateway":"192.0.2.1","dev":"enp1s0"}]`).LAN()
	if got.Address != "192.0.2.10" || got.Kind != "wired" || got.Prefix != 24 {
		t.Fatalf("LAN() without prefsrc = %+v", got)
	}
}

// The Control Panel moves the apps' home network only off a card that has no link.
func TestLANNamesTheWiredCardsWithoutALink(t *testing.T) {
	sys, _ := scratch(t)
	card := func(name, carrier string, files ...string) {
		write(t, filepath.Join(sys, "class", "net", name, "carrier"), carrier)
		for _, file := range files {
			write(t, filepath.Join(sys, "class", "net", name, file), "1")
		}
	}
	card("enp1s0", "1\n", "device/vendor")
	card("enp2s0", "0\n", "device/vendor")
	card("wlp3s0", "0\n", "device/vendor", "wireless/status")
	card("incusbr0", "0\n")
	write(t, filepath.Join(sys, "class", "net", "enp4s0", "device", "vendor"), "1") // off: its carrier can't be read
	got := lanReader(sys, `[{"dst":"1.1.1.1","gateway":"192.0.2.1","dev":"enp1s0","prefsrc":"192.0.2.10"}]`).LAN()
	if got.Interface != "enp1s0" || !reflect.DeepEqual(got.WithoutLink, []string{"enp2s0"}) {
		t.Fatalf("LAN() = %+v, want enp1s0 with only enp2s0 without a link", got)
	}
}

func TestLANPrefixIsTheOneOfTheRoutesAddress(t *testing.T) {
	sys, _ := scratch(t)
	write(t, filepath.Join(sys, "class", "net", "enp1s0", "type"), "1")
	write(t, filepath.Join(sys, "class", "net", "wlp2s0", "wireless", "x"), "")
	reader := func(route, addresses string, err error) *Reader {
		return &Reader{SysRoot: sys, Route: func(context.Context) ([]byte, error) { return []byte(route), nil },
			Addresses: func(context.Context) ([]byte, error) { return []byte(addresses), err }}
	}
	// A box with two addresses on its card: the prefix of the address the route uses, not of the first one.
	two := `[{"ifname":"enp1s0","addr_info":[{"family":"inet6","local":"2001:db8::1","prefixlen":64,"scope":"global"},` +
		`{"family":"inet","local":"169.254.3.4","prefixlen":16,"scope":"link"},` +
		`{"family":"inet","local":"10.1.0.5","prefixlen":16,"scope":"global"},` +
		`{"family":"inet","local":"192.168.77.40","prefixlen":24,"scope":"global"}]}]`
	got := reader(`[{"gateway":"192.168.77.1","dev":"enp1s0","prefsrc":"192.168.77.40"}]`, two, nil).LAN()
	if got.Address != "192.168.77.40" || got.Prefix != 24 {
		t.Fatalf("LAN() with two addresses = %+v, want 192.168.77.40/24", got)
	}
	// Without prefsrc: the first global IPv4 address and its prefix.
	got = reader(`[{"gateway":"10.1.0.1","dev":"enp1s0"}]`, two, nil).LAN()
	if got.Address != "10.1.0.5" || got.Prefix != 16 {
		t.Fatalf("LAN() without prefsrc = %+v, want 10.1.0.5/16", got)
	}
	// Wi-Fi boxes have a home network too.
	got = lanReader(sys, `[{"gateway":"198.51.100.1","dev":"wlp2s0","prefsrc":"198.51.100.7"}]`).LAN()
	if got.Kind != "wireless" || got.Prefix != 22 {
		t.Fatalf("LAN() on Wi-Fi = %+v, want prefix 22", got)
	}
	// The address list unreadable, or a prefix out of range: the address from the route, no prefix (unknown).
	for _, c := range []struct {
		addresses string
		err       error
	}{
		{"", context.DeadlineExceeded},
		{"not json", nil},
		{`[{"ifname":"enp1s0","addr_info":[{"family":"inet","local":"192.168.77.40","prefixlen":33,"scope":"global"}]}]`, nil},
		{`[{"ifname":"enp1s0","addr_info":[{"family":"inet","local":"192.168.77.41","prefixlen":24,"scope":"global"}]}]`, nil},
		{`[{"ifname":"eth9","addr_info":[{"family":"inet","local":"192.168.77.40","prefixlen":24,"scope":"global"}]}]`, nil},
	} {
		got = reader(`[{"gateway":"192.168.77.1","dev":"enp1s0","prefsrc":"192.168.77.40"}]`, c.addresses, c.err).LAN()
		if got.Address != "192.168.77.40" || got.Prefix != 0 || got.Kind != "wired" {
			t.Fatalf("LAN() with addresses %q = %+v, want the route's address and no prefix", c.addresses, got)
		}
	}
}

func TestLANRefusesWiFiBridgesOfTheBoxAndNoRoute(t *testing.T) {
	sys, _ := scratch(t)
	write(t, filepath.Join(sys, "class", "net", "wlp2s0", "wireless", "x"), "")
	write(t, filepath.Join(sys, "class", "net", "wlan0", "phy80211", "name"), "phy0")
	for _, c := range []struct{ route, kind string }{
		{`[{"gateway":"192.0.2.1","dev":"wlp2s0","prefsrc":"192.0.2.10"}]`, "wireless"},
		{`[{"gateway":"192.0.2.1","dev":"wlan0","prefsrc":"192.0.2.10"}]`, "wireless"},
		{`[{"gateway":"10.0.0.1","dev":"incusbr0"}]`, "none"},
		{`[{"gateway":"100.64.0.1","dev":"tailscale0"}]`, "none"},
		{`[]`, "none"},
		{`not json`, "unknown"},
		{`[{"gateway":"192.0.2.1","dev":"gone0"}]`, "none"},
		{`[{"gateway":"192.0.2.1","dev":"x; rm -rf /"}]`, "none"},
	} {
		got := lanReader(sys, c.route).LAN()
		if got.Kind != c.kind || got.Detail == "" {
			t.Fatalf("LAN(%s) = %+v, want kind %s with a detail", c.route, got, c.kind)
		}
	}
}

func TestLANThatCannotReadTheRoutesIsUnknownNotNoCable(t *testing.T) {
	sys, _ := scratch(t)
	reader := &Reader{SysRoot: sys, Route: func(context.Context) ([]byte, error) { return nil, context.DeadlineExceeded }}
	got := reader.LAN()
	if got.Kind != "unknown" || got.Detail != "The box could not tell which network it is on; try again in a moment." {
		t.Fatalf("LAN() with a failing route read = %+v", got)
	}
}
