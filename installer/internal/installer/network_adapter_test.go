package installer

import (
	"net"
	"testing"
)

func TestDiscoverApplianceNetworkAdaptersUsesStablePhysicalIdentities(t *testing.T) {
	previous := listNetworkInterfaces
	listNetworkInterfaces = func() ([]net.Interface, error) {
		return []net.Interface{
			{Name: "veth9", HardwareAddr: net.HardwareAddr{0x02, 0, 0, 0, 0, 9}},
			{Name: "enp2s0", HardwareAddr: net.HardwareAddr{0x02, 0, 0, 0, 0, 2}},
			{Name: "enp1s0", HardwareAddr: net.HardwareAddr{0x02, 0, 0, 0, 0, 1}},
			{Name: "lo", Flags: net.FlagLoopback},
			{Name: "multicast", HardwareAddr: net.HardwareAddr{0x01, 0, 0, 0, 0, 1}},
		}, nil
	}
	carrier := readAdapterCarrier
	linked := ""
	readAdapterCarrier = func(name string) bool { return name == linked }
	t.Cleanup(func() { listNetworkInterfaces, readAdapterCarrier = previous, carrier })

	adapters, err := discoverApplianceNetworkAdapters()
	if err != nil {
		t.Fatal(err)
	}
	if len(adapters) != 2 || adapters[0].Name != "enp1s0" || adapters[1].MAC != "02:00:00:00:00:02" {
		t.Fatalf("unexpected physical adapter set: %+v", adapters)
	}
	if cableIn(adapters) || linkedWiredPort() != "" {
		t.Fatal("a port without a cable counts as linked")
	}
	// The port with the cable comes first.
	linked = "enp2s0"
	adapters, err = discoverApplianceNetworkAdapters()
	if err != nil || adapters[0].Name != "enp2s0" || !adapters[0].Carrier || adapters[1].Carrier || !cableIn(adapters) || linkedWiredPort() != "enp2s0" {
		t.Fatalf("linked port: %+v %v", adapters, err)
	}
}
