package networkchange

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func anyPortBox(t *testing.T, profile string) string {
	root := t.TempDir()
	for name, body := range map[string]string{anyPortName: "", "network-profile.json": profile} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestAnyPortCountsOnlyWithAnOpenSetting(t *testing.T) {
	open := `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}`
	for profile, want := range map[string]bool{
		open: true,
		strings.Replace(open, `"ipv4"`, `"adapter_mac":"02:00:00:00:00:01","ipv4"`, 1): false,
		strings.Replace(open, `"dhcp"`, `"static","address":"192.0.2.5/24"`, 1):        false,
		strings.Replace(open, `"ipv4"`, `"adapter_mac":"","ipv4"`, 1):                  true,
		"{": false,
	} {
		root := anyPortBox(t, profile)
		if got := AnyPort(root); got != want {
			t.Errorf("%s: %t", profile, got)
		}
		file := filepath.Join(t.TempDir(), "network", "30-youeye-spare.network")
		if err := PrepareSparePorts(root, file); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(file); (err == nil) != want {
			t.Errorf("%s: spare ports' file %v", profile, err)
		}
		if err := forgetAnyPort(root); (err == nil) != (profile != "{") {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(root, anyPortName)); profile != "{" && (err == nil) != want {
			t.Errorf("%s: marker after a kept change: %v", profile, err)
		}
	}
	root := anyPortBox(t, open)
	if err := os.Remove(filepath.Join(root, anyPortName)); err != nil {
		t.Fatal(err)
	}
	if AnyPort(root) {
		t.Error("a box without the marker follows its cable")
	}
}

// Both writers of the spare ports' file write the same one.
func TestSparePortsFileIsTheNetworkSteps(t *testing.T) {
	script, err := os.ReadFile("../boot/scripts/network.sh")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(script), `spare="`+strings.TrimSuffix(sparePorts, "\n")+`"`) || !strings.Contains(string(script), SparePortsFile) {
		t.Error("network.sh writes another file for the spare ports")
	}
}

func TestOnlyAKeptChangeEndsAnyPort(t *testing.T) {
	root := anyPortBox(t, `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:01","ipv4":{"mode":"dhcp"}}`)
	m := &Manager{Root: root}
	for _, phase := range []string{PhaseChecking, PhaseWaitingKeep, PhaseUndoing, PhaseUndone, PhaseFailed, PhaseKept} {
		if err := m.write(Record{ID: "netchange-test", Phase: phase}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(root, anyPortName)); (err != nil) != (phase == PhaseKept) {
			t.Fatalf("%s: marker %v", phase, err)
		}
	}
}
