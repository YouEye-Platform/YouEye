package incus

import (
	"net"
	"testing"
)

func TestBridgeIPv4(t *testing.T) {
	ip := func(cidr string) net.Addr {
		addr, network, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatal(err)
		}
		network.IP = addr
		return network
	}
	for _, c := range []struct {
		name  string
		addrs []net.Addr
		want  string
	}{
		{"the bridge's IPv4 with its prefix", []net.Addr{ip("fd42::1/64"), ip("10.75.26.1/24"), ip("169.254.3.4/16")}, "10.75.26.1/24"},
		{"none", []net.Addr{ip("fe80::1/64")}, ""},
		{"two: Incus says which is its", []net.Addr{ip("10.75.26.1/24"), ip("192.0.2.4/24")}, ""},
	} {
		if got := bridgeIPv4(c.addrs); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}
