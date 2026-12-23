package mdns

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestHostRecord(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var r HostRecord
	check := func(step, windows string, due bool) {
		t.Helper()
		if got := r.WindowsName("youeye", now); got != windows || r.Due(now) != due {
			t.Fatalf("%s: Windows name %q, due %v", step, got, r.Due(now))
		}
	}
	check("no name of its own", "youeye", false)
	if r.WindowsName("", now) != "" {
		t.Fatal("named before Avahi told its own name")
	}
	if !r.Want("anna", "192.0.2.1", now) || r.Want("anna", "192.0.2.1", now) {
		t.Fatal("a new name is registered once")
	}
	check("undecided", "", true)
	r.Held()
	check("held", "anna", true)

	// Another device takes the name while it is held: back to Avahi's own, one try after a minute, then fewer.
	r.Ended(now)
	check("lost", "youeye", false)
	now = now.Add(time.Minute)
	check("tried again after a minute", "youeye", true)
	r.Ended(now)
	now = now.Add(9 * time.Minute)
	check("the name is another device's", "youeye", false)
	now = now.Add(time.Minute)
	check("tried again, still not held", "youeye", true)
	r.Held()
	check("back", "anna", true)

	// A rename or a new address starts over; an outcome that never comes doesn't keep the box from Windows.
	if !r.Want("anna", "192.0.2.2", now) || !r.Want("ben", "192.0.2.2", now) {
		t.Fatal("not registered again")
	}
	check("renamed", "", true)
	now = now.Add(DecideWithin)
	check("no outcome", "youeye", true)
	r.Failed(now)
	check("could not start", "youeye", false)
	now = now.Add(time.Minute)
	check("could not start, a minute later", "youeye", true)
	r.Want("", "", now)
	check("stopped", "youeye", false)
}

func TestWatchPublish(t *testing.T) {
	var log bytes.Buffer
	held := 0
	WatchPublish(strings.NewReader("Name collision, picking new name '(null)'.\n"), &log, func() { held++ })
	if held != 0 {
		t.Fatal("a clash is not a held name")
	}
	WatchPublish(strings.NewReader("Established under name 'anna.local'\nGot SIGTERM, quitting.\n"), &log, func() { held++ })
	if held != 1 || strings.Count(log.String(), "\n") != 3 {
		t.Fatal(held, log.String())
	}
}

func TestLabel(t *testing.T) {
	for name, want := range map[string]string{
		" - La  Forêt! ": "la-foret", "Straße": "strasse", "STRAẞE": "strasse", "Bjørn": "bjorn", "Bǿrn Ǽ": "born-ae", "Łódź": "lodz",
		"Ærø & Œuf": "aero-oeuf", "Đorđe": "dorde", "İstanbul Işık": "istanbul-isik", "Þór": "thor",
		"Box 7": "box-7", "7 Box": "7-box", "0x7 Box": "0x7-box",
		// Windows reads these as an address, or as itself.
		"Дом 7": "", "Сервер 2": "", "2024": "", "7-7": "", "0x7F": "", "Localhost": "",
		"Дом": "", "": "",
	} {
		if got := Label(name); got != want {
			t.Errorf("%q: %q, want %q", name, got, want)
		}
	}
	if len(Label(strings.Repeat("Z", 80))) != 63 {
		t.Error("longer than a DNS label")
	}
}
