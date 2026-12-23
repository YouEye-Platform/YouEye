package incus

import (
	"strings"
	"testing"
)

func TestSystemDNSKeepsTheIdentityRecordAndOtherLines(t *testing.T) {
	current := strings.Join([]string{
		"host-record=youeye-caddy.youeye,10.1.1.13",
		"host-record=id.home.example,10.1.1.13",
		"server=10.9.9.9",
	}, "\n")
	got := SystemDNS(current, "10.2.2")
	want := strings.Join([]string{
		"host-record=youeye-api.youeye,10.2.2.19",
		"host-record=youeye-caddy.youeye,10.2.2.13",
		"host-record=youeye-control.youeye,10.2.2.16",
		"host-record=youeye-drive.youeye,10.2.2.20",
		"host-record=youeye-id.youeye,10.2.2.18",
		"host-record=youeye-pihole.youeye,10.2.2.14",
		"host-record=youeye-pointer.youeye,10.2.2.17",
		"host-record=youeye-postgres.youeye,10.2.2.10",
		"host-record=youeye-ui.youeye,10.2.2.15",
		"host-record=id.home.example,10.2.2.13",
		"server=10.9.9.9",
	}, "\n")
	if got != want {
		t.Fatalf("SystemDNS:\n%s\nwant:\n%s", got, want)
	}
	if again := SystemDNS(got, "10.2.2"); again != got {
		t.Fatalf("not stable:\n%s", again)
	}
}

func TestSystemDNSOnAnEmptyBridge(t *testing.T) {
	got := SystemDNS("", "10.3.3")
	if strings.Count(got, "host-record=") != len(SystemContainerIPOffsets) || strings.Contains(got, "\n\n") {
		t.Fatalf("SystemDNS of nothing:\n%s", got)
	}
}
