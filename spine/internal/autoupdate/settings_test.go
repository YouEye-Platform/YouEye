package autoupdate

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseAbsentBlockMeansDefaults(t *testing.T) {
	settings, warnings := Parse([]byte("site_name: Home\nbackup:\n  enabled: true\n"))
	if !settings.System || !settings.Apps || settings.Window != DefaultWindow || settings.NoticeShown || settings.Zone != "" || len(warnings) != 0 {
		t.Fatalf("got %+v %v", settings, warnings)
	}
	if DefaultWindow.String() != "03:00–05:00" {
		t.Fatalf("default window %s", DefaultWindow)
	}
}

func TestParseBlock(t *testing.T) {
	settings, warnings := Parse([]byte(`timezone: Europe/Berlin
updates:
  system: false
  window: {start: "22:30", end: "01:15"}
  notice_shown: true
`))
	if settings.System || !settings.Apps || settings.Window != (Window{22*60 + 30, 75}) || !settings.NoticeShown || settings.Zone != "Europe/Berlin" || len(warnings) != 0 {
		t.Fatalf("got %+v %v", settings, warnings)
	}
}

func TestParseBadWindowFallsBackWithWarning(t *testing.T) {
	for _, body := range []string{`{start: "3am", end: "05:00"}`, `{start: "03:00", end: "03:00"}`, `{start: "24:00", end: "01:00"}`} {
		settings, warnings := Parse([]byte("updates:\n  window: " + body + "\n"))
		if settings.Window != DefaultWindow || len(warnings) != 1 {
			t.Fatalf("%s: got %+v %v", body, settings, warnings)
		}
	}
	settings, warnings := Parse([]byte(": not yaml"))
	if !settings.System || len(warnings) != 1 {
		t.Fatalf("unreadable file: %+v %v", settings, warnings)
	}
}

func TestParseZoneFromExtra(t *testing.T) {
	settings, _ := Parse([]byte("extra:\n  timezone: Asia/Tokyo\n"))
	if settings.Zone != "Asia/Tokyo" {
		t.Fatalf("zone %q", settings.Zone)
	}
	settings, _ = Parse([]byte("timezone: Europe/Paris\nextra:\n  timezone: Asia/Tokyo\n"))
	if settings.Zone != "Europe/Paris" {
		t.Fatalf("top-level zone must win, got %q", settings.Zone)
	}
}

func TestReadMissingFile(t *testing.T) {
	settings, warnings, err := Read(filepath.Join(t.TempDir(), "absent.yaml"))
	if err != nil || !settings.System || settings.Window != DefaultWindow || len(warnings) != 0 {
		t.Fatalf("got %+v %v %v", settings, warnings, err)
	}
	path := filepath.Join(t.TempDir(), "youeye.yaml")
	if err := os.WriteFile(path, []byte("updates:\n  apps: false\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if settings, _, err = Read(path); err != nil || settings.Apps || !settings.System {
		t.Fatalf("got %+v %v", settings, err)
	}
}

func TestParseWindowRange(t *testing.T) {
	window, err := ParseWindowRange("3:00–5:30")
	if err != nil || window != (Window{180, 330}) || window.StartClock() != "03:00" || window.EndClock() != "05:30" {
		t.Fatalf("got %+v %v", window, err)
	}
	for _, bad := range []string{"03:00", "03:00-03:00", "03-05", "03:00-25:00", "a:bc-01:00"} {
		if _, err := ParseWindowRange(bad); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestLocation(t *testing.T) {
	for _, name := range []string{"", "UTC"} {
		if location, err := Location(name); err != nil || location != time.UTC {
			t.Fatalf("%q: %v %v", name, location, err)
		}
	}
	if location, err := Location("Australia/Melbourne"); err != nil || location.String() != "Australia/Melbourne" {
		t.Fatalf("got %v %v", location, err)
	}
	for _, bad := range []string{"Local", "Mars/Olympus", "../../etc/passwd", "/etc/localtime"} {
		if _, err := Location(bad); err == nil || !strings.Contains(err.Error(), "unknown time zone") {
			t.Fatalf("%q: %v", bad, err)
		}
	}
}

func at(t *testing.T, zone, value string) time.Time {
	t.Helper()
	location, err := time.LoadLocation(zone)
	if err != nil {
		t.Fatal(err)
	}
	moment, err := time.ParseInLocation("2006-01-02 15:04", value, location)
	if err != nil {
		t.Fatal(err)
	}
	return moment
}

func TestWindowAtInsideAndOutside(t *testing.T) {
	location, _ := time.LoadLocation("Europe/Berlin")
	cases := []struct {
		now        string
		inside     bool
		start, end string
	}{
		{"2026-06-10 02:59", false, "2026-06-10 03:00", "2026-06-10 05:00"},
		{"2026-06-10 03:00", true, "2026-06-10 03:00", "2026-06-10 05:00"},
		{"2026-06-10 04:59", true, "2026-06-10 03:00", "2026-06-10 05:00"},
		{"2026-06-10 05:00", false, "2026-06-11 03:00", "2026-06-11 05:00"},
		{"2026-06-10 23:00", false, "2026-06-11 03:00", "2026-06-11 05:00"},
	}
	for _, c := range cases {
		start, end, inside := DefaultWindow.At(at(t, "Europe/Berlin", c.now), location)
		if inside != c.inside || !start.Equal(at(t, "Europe/Berlin", c.start)) || !end.Equal(at(t, "Europe/Berlin", c.end)) {
			t.Fatalf("%s: got %v %v %v", c.now, start, end, inside)
		}
	}
	// The same instant in UTC is outside a Berlin window that it is inside of in Berlin.
	now := at(t, "Europe/Berlin", "2026-06-10 03:30")
	if _, _, inside := DefaultWindow.At(now, time.UTC); inside {
		t.Fatal("01:30 UTC is not inside 03:00–05:00 UTC")
	}
}

func TestWindowAcrossMidnight(t *testing.T) {
	window := Window{Start: 23 * 60, End: 60}
	location, _ := time.LoadLocation("Asia/Tokyo")
	for _, c := range []struct {
		now        string
		inside     bool
		start      string
		night      string
		remainMins int
	}{
		{"2026-03-01 23:30", true, "2026-03-01 23:00", "2026-03-01", 90},
		{"2026-03-02 00:30", true, "2026-03-01 23:00", "2026-03-01", 30},
		{"2026-03-02 01:00", false, "2026-03-02 23:00", "2026-03-02", 0},
		{"2026-03-02 22:00", false, "2026-03-02 23:00", "2026-03-02", 0},
	} {
		now := at(t, "Asia/Tokyo", c.now)
		start, end, inside := window.At(now, location)
		if inside != c.inside || !start.Equal(at(t, "Asia/Tokyo", c.start)) || Night(start) != c.night {
			t.Fatalf("%s: got %v %v %v", c.now, start, end, inside)
		}
		if inside && int(end.Sub(now).Minutes()) != c.remainMins {
			t.Fatalf("%s: %v left", c.now, end.Sub(now))
		}
	}
}

func TestWindowAcrossDaylightSaving(t *testing.T) {
	location, _ := time.LoadLocation("Europe/Berlin")
	// 2026-03-29: clocks go from 02:00 to 03:00. A 02:00–04:00 window is one hour long that night.
	window := Window{Start: 2 * 60, End: 4 * 60}
	now := at(t, "Europe/Berlin", "2026-03-29 03:10")
	start, end, inside := window.At(now, location)
	if !inside || end.Sub(start) != time.Hour || end.Sub(now) != 50*time.Minute {
		t.Fatalf("spring forward: %v %v %v", start, end, inside)
	}
	// 2026-10-25: clocks go from 03:00 back to 02:00. The default window is three hours long that night.
	start, end, inside = DefaultWindow.At(time.Date(2026, 10, 25, 1, 30, 0, 0, time.UTC), location) // 02:30 CET
	if inside || end.Sub(start) != 2*time.Hour {
		t.Fatalf("before the window on the fall-back night: %v %v %v", start, end, inside)
	}
	twoHourOne := Window{Start: 1 * 60, End: 4 * 60}
	start, end, _ = twoHourOne.At(time.Date(2026, 10, 25, 0, 30, 0, 0, time.UTC), location)
	if end.Sub(start) != 4*time.Hour {
		t.Fatalf("fall back: 01:00–04:00 spans %v", end.Sub(start))
	}
}

func TestWindowStartInASkippedHourMovesLater(t *testing.T) {
	// Clocks go from 02:00 to 03:00 on these nights; a 02:30 start is read as 03:30, west and east of UTC.
	for _, c := range []struct {
		zone string
		now  time.Time
		want time.Time
	}{
		{"America/New_York", time.Date(2026, 3, 8, 5, 0, 0, 0, time.UTC), time.Date(2026, 3, 8, 7, 30, 0, 0, time.UTC)},
		{"Australia/Melbourne", time.Date(2026, 10, 3, 14, 0, 0, 0, time.UTC), time.Date(2026, 10, 3, 16, 30, 0, 0, time.UTC)},
	} {
		location, err := time.LoadLocation(c.zone)
		if err != nil {
			t.Fatal(err)
		}
		start, end, inside := (Window{Start: 2*60 + 30, End: 5 * 60}).At(c.now, location)
		if !start.Equal(c.want) || inside || end.Sub(start) != 90*time.Minute {
			t.Fatalf("%s: start %v (want %v), end %v, inside %v", c.zone, start.UTC(), c.want, end.UTC(), inside)
		}
	}
}
