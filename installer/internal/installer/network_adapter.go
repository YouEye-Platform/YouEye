package installer

import (
	"net"
	"os"
	"sort"
	"strings"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

type applianceNetworkAdapter struct {
	Name string
	MAC  string
	// Carrier: a cable is plugged in, with something switched on at its
	// other end.
	Carrier bool
}

var (
	listNetworkInterfaces = net.Interfaces
	readAdapterCarrier    = func(name string) bool {
		raw, err := os.ReadFile("/sys/class/net/" + name + "/carrier")
		return err == nil && strings.TrimSpace(string(raw)) == "1"
	}
)

// discoverApplianceNetworkAdapters lists the wired ports, the ones with a
// cable first. It only reads what the kernel already knows, so an open page
// asks it every second.
func discoverApplianceNetworkAdapters() ([]applianceNetworkAdapter, error) {
	interfaces, err := listNetworkInterfaces()
	if err != nil {
		return nil, err
	}
	adapters := make([]applianceNetworkAdapter, 0, len(interfaces))
	for _, candidate := range interfaces {
		name := strings.TrimSpace(candidate.Name)
		hardware := candidate.HardwareAddr
		if candidate.Flags&net.FlagLoopback != 0 || virtualNetworkInterface(name) || wifi.Wireless("/sys/class/net/"+name) || len(hardware) != 6 || hardware[0]&1 != 0 {
			continue
		}
		adapters = append(adapters, applianceNetworkAdapter{Name: name, MAC: hardware.String(), Carrier: readAdapterCarrier(name)})
	}
	sort.Slice(adapters, func(left, right int) bool {
		if adapters[left].Carrier != adapters[right].Carrier {
			return adapters[left].Carrier
		}
		return adapters[left].Name < adapters[right].Name
	})
	return adapters, nil
}

func cableIn(adapters []applianceNetworkAdapter) bool {
	return len(adapters) > 0 && adapters[0].Carrier
}

// linkedWiredPort is the first port with a cable, or "".
func linkedWiredPort() string {
	adapters, err := discoverApplianceNetworkAdapters()
	if err != nil || !cableIn(adapters) {
		return ""
	}
	return adapters[0].Name
}

func virtualNetworkInterface(name string) bool {
	for _, prefix := range []string{"br-", "docker", "fwbr", "incusbr", "lo", "lxdbr", "tap", "tun", "veth", "virbr"} {
		if name == prefix || strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}
