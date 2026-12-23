package mdns

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAnnouncements(t *testing.T) {
	dir := t.TempDir()
	state, site := filepath.Join(dir, "announce"), filepath.Join(dir, "site")
	check := func(changed bool, host string, wants ...string) {
		t.Helper()
		a := read(state, site, "192.0.2.1", "youeye-2")
		got, err := a.Publish(dir)
		if err != nil || got != changed {
			t.Fatal(got, err)
		}
		if a.Host != host {
			t.Fatalf("host %q, want %q", a.Host, host)
		}
		service, err := os.ReadFile(filepath.Join(dir, "avahi-services/drive.service"))
		if len(wants) == 0 {
			if !os.IsNotExist(err) {
				t.Fatal("unexpected service")
			}
			return
		}
		for _, want := range wants {
			if !strings.Contains(string(service), want) {
				t.Fatalf("missing %s in %s", want, service)
			}
		}
		if strings.Contains(string(service), "_adisk") != (a.TimeMachine != "") {
			t.Fatal("unexpected backup disk")
		}
	}
	rename := func(name string) {
		if err := os.WriteFile(site, []byte("setup_completed: true\nsite_name: "+name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	rename("Café & Дом")
	check(false, "")
	if err := (Drive{SMB: true}).Save(state); err != nil {
		t.Fatal(err)
	}
	check(true, "cafe", "Café &amp; Дом", "_smb._tcp", "445", "_device-info")
	check(false, "cafe", "Café")
	rename("Дом 7")
	check(true, "youeye-2", "Дом 7")
	rename("Дом")
	check(true, "youeye-2", "Дом")
	if err := (Drive{true, "Time Machine"}).Save(state); err != nil {
		t.Fatal(err)
	}
	check(true, "youeye-2", "sys=waMa=0,adVF=0x100", "dk0=adVN=Time Machine,adVF=0x82")
	if err := (Drive{}).Save(state); err != nil {
		t.Fatal(err)
	}
	check(true, "")
}
