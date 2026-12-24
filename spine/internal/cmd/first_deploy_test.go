package cmd

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestNetworkLinks(t *testing.T) {
	sys, routes := t.TempDir(), filepath.Join(t.TempDir(), "route")
	port := func(name, carrier string, wireless bool) {
		dir := filepath.Join(sys, name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if wireless {
			if err := os.MkdirAll(filepath.Join(dir, "phy80211"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(dir, "carrier"), []byte(carrier+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	port("eno1", "0", false)
	port("eno2", "0", false)
	port("wlp1s0", "1", true)
	port("incusbr0", "1", false)
	port("vethabc", "1", false)
	if links, cabled := networkLinks(sys, routes); links != "eno1=false eno2=false wlp1s0=true" || cabled {
		t.Fatalf("%q %t", links, cabled)
	}
	port("eno2", "1", false)
	if err := os.WriteFile(routes, []byte("Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n"+
		"eno2\t00000000\t0101A8C0\t0003\t0\t0\t1024\t00000000\t0\t0\t0\n"+
		"eno2\t0001A8C0\t00000000\t0001\t0\t0\t1024\t00FFFFFF\t0\t0\t0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if links, cabled := networkLinks(sys, routes); links != "eno1=false eno2=true wlp1s0=true route=eno2" || !cabled {
		t.Fatalf("%q %t", links, cabled)
	}
}

func TestTheFirstStartIsAGoStep(t *testing.T) {
	names := bootStepNames()
	for _, name := range []string{"bless", "first-deploy", "network", "setup-gate", "setup-page"} {
		if !slices.Contains(names, name) {
			t.Fatalf("%v misses %s", names, name)
		}
	}
	if len(names) != 5 || goBootSteps["first-deploy"] == nil {
		t.Fatalf("%v", names)
	}
}
