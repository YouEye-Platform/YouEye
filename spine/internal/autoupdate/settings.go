// Package autoupdate holds the box's automatic-update settings (the `updates:` block and the top-level `timezone`
// of youeye.yaml) and the window maths the nightly System job uses. Every key is optional: an absent block means
// automatic updates on, in the default window, in UTC.
package autoupdate

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	// The image has no tzdata package: Go's own copy of the zone database names every zone the owner can pick.
	_ "time/tzdata"

	"gopkg.in/yaml.v3"
)

// ConfigPath is youeye.yaml on an installed box.
const ConfigPath = "/var/lib/youeye/config/youeye.yaml"

// DefaultWindow is 03:00–05:00 box time.
var DefaultWindow = Window{Start: 3 * 60, End: 5 * 60}

// Window is a daily span of box time, in minutes after midnight. End before Start crosses midnight.
type Window struct {
	Start, End int
}

// Settings are the automatic-update settings with the defaults filled in.
type Settings struct {
	System      bool
	Apps        bool
	Window      Window
	NoticeShown bool
	// Zone is the box's time zone as configured ("" when none is set: UTC).
	Zone string
}

// Block is the `updates:` block as stored. Every key is optional.
type Block struct {
	System      *bool        `yaml:"system,omitempty" json:"system,omitempty"`
	Apps        *bool        `yaml:"apps,omitempty" json:"apps,omitempty"`
	Window      *BlockWindow `yaml:"window,omitempty" json:"window,omitempty"`
	NoticeShown *bool        `yaml:"notice_shown,omitempty" json:"notice_shown,omitempty"`
}

// BlockWindow is the stored window, "HH:MM" each.
type BlockWindow struct {
	Start string `yaml:"start" json:"start"`
	End   string `yaml:"end" json:"end"`
}

type file struct {
	Timezone string                 `yaml:"timezone"`
	Extra    map[string]interface{} `yaml:"extra"`
	Updates  *Block                 `yaml:"updates"`
}

// Parse reads the settings from youeye.yaml's content. A value that can't be used falls back to its default and is
// named in the warnings; nothing here fails the caller.
func Parse(data []byte) (Settings, []string) {
	out := Settings{System: true, Apps: true, Window: DefaultWindow}
	var warnings []string
	var f file
	if err := yaml.Unmarshal(data, &f); err != nil {
		return out, []string{"youeye.yaml can't be read (" + err.Error() + "): automatic updates use their defaults"}
	}
	out.Zone = strings.TrimSpace(f.Timezone)
	if out.Zone == "" {
		// A Spine without the timezone key stores a string the Control Panel sends under extra.
		if zone, ok := f.Extra["timezone"].(string); ok {
			out.Zone = strings.TrimSpace(zone)
		}
	}
	if f.Updates == nil {
		return out, warnings
	}
	if f.Updates.System != nil {
		out.System = *f.Updates.System
	}
	if f.Updates.Apps != nil {
		out.Apps = *f.Updates.Apps
	}
	if f.Updates.NoticeShown != nil {
		out.NoticeShown = *f.Updates.NoticeShown
	}
	if f.Updates.Window != nil {
		window, err := ParseWindow(f.Updates.Window.Start, f.Updates.Window.End)
		if err != nil {
			warnings = append(warnings, "the automatic update window "+err.Error()+": using "+DefaultWindow.String())
		} else {
			out.Window = window
		}
	}
	return out, warnings
}

// Read reads the settings from a youeye.yaml file; a missing file means the defaults.
func Read(path string) (Settings, []string, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return Settings{System: true, Apps: true, Window: DefaultWindow}, nil, nil
	}
	if err != nil {
		return Settings{}, nil, err
	}
	settings, warnings := Parse(data)
	return settings, warnings, nil
}

// ParseClock reads "HH:MM" (24-hour) as minutes after midnight.
func ParseClock(value string) (int, error) {
	value = strings.TrimSpace(value)
	parts := strings.Split(value, ":")
	if len(parts) != 2 || len(parts[0]) < 1 || len(parts[0]) > 2 || len(parts[1]) != 2 {
		return 0, fmt.Errorf("%q is not a time like 03:00", value)
	}
	hour, err1 := strconv.Atoi(parts[0])
	minute, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || hour < 0 || hour > 23 || minute < 0 || minute > 59 {
		return 0, fmt.Errorf("%q is not a time like 03:00", value)
	}
	return hour*60 + minute, nil
}

// ParseWindow reads a start and an end ("HH:MM" each). They must differ; the end may be after midnight.
func ParseWindow(start, end string) (Window, error) {
	s, err := ParseClock(start)
	if err != nil {
		return Window{}, err
	}
	e, err := ParseClock(end)
	if err != nil {
		return Window{}, err
	}
	if s == e {
		return Window{}, fmt.Errorf("starts and ends at the same time (%s)", clock(s))
	}
	return Window{Start: s, End: e}, nil
}

// ParseWindowRange reads "HH:MM-HH:MM" (an en dash works too).
func ParseWindowRange(value string) (Window, error) {
	value = strings.ReplaceAll(value, "–", "-")
	parts := strings.Split(value, "-")
	if len(parts) != 2 {
		return Window{}, fmt.Errorf("%q is not a window like 03:00-05:00", value)
	}
	return ParseWindow(parts[0], parts[1])
}

func clock(minutes int) string { return fmt.Sprintf("%02d:%02d", minutes/60, minutes%60) }

// StartClock and EndClock are the window's ends as stored ("HH:MM").
func (w Window) StartClock() string { return clock(w.Start) }
func (w Window) EndClock() string   { return clock(w.End) }
func (w Window) String() string     { return w.StartClock() + "–" + w.EndClock() }

// Location loads a time zone by IANA name. "" is UTC; "Local" is refused (the box's own clock is UTC and says nothing
// about the household's zone).
func Location(name string) (*time.Location, error) {
	name = strings.TrimSpace(name)
	if name == "" || name == "UTC" {
		return time.UTC, nil
	}
	if name == "Local" || strings.HasPrefix(name, "/") || strings.Contains(name, "..") {
		return nil, fmt.Errorf("unknown time zone %q", name)
	}
	location, err := time.LoadLocation(name)
	if err != nil {
		return nil, fmt.Errorf("unknown time zone %q", name)
	}
	return location, nil
}

// At places now against the window in the given zone. inside reports that now lies in a window; start and end are
// that window, or else the next one. Times are wall-clock times of the zone, so across a daylight-saving change the
// window keeps its clock times and is an hour shorter or longer that night (a clock time the change skips moves
// later by the skipped length, see wallClock).
func (w Window) At(now time.Time, location *time.Location) (start, end time.Time, inside bool) {
	local := now.In(location)
	year, month, day := local.Date()
	span := func(offset int) (time.Time, time.Time) {
		s := wallClock(year, month, day+offset, w.Start, location)
		endDay := day + offset
		if w.End <= w.Start {
			endDay++
		}
		return s, wallClock(year, month, endDay, w.End, location)
	}
	// A window that crosses midnight may have started yesterday.
	for _, offset := range []int{-1, 0} {
		s, e := span(offset)
		if !now.Before(s) && now.Before(e) {
			return s, e, true
		}
	}
	s, e := span(0)
	if !now.Before(s) {
		s, e = span(1)
	}
	return s, e, false
}

// wallClock is the instant the zone's clocks show minutes after midnight on that day. A clock time a daylight-saving
// change skips does not exist; it is read with the offset from before the change, which lands it the skipped length
// later (02:30 on the night clocks go from 02:00 to 03:00 is 03:30), in either hemisphere. time.Date alone makes no
// such promise: west of UTC it gives the earlier hour.
func wallClock(year int, month time.Month, day, minutes int, location *time.Location) time.Time {
	hour, minute := minutes/60, minutes%60
	t := time.Date(year, month, day, hour, minute, 0, 0, location)
	if t.Hour() == hour && t.Minute() == minute {
		return t
	}
	wall := time.Date(year, month, day, hour, minute, 0, 0, time.UTC)
	_, before := wall.Add(-12 * time.Hour).In(location).Zone()
	_, after := wall.Add(12 * time.Hour).In(location).Zone()
	return wall.Add(-time.Duration(min(before, after)) * time.Second).In(location)
}

// Night names a window by the box-time date it starts on, so that "tonight" means the same window before and after
// midnight.
func Night(start time.Time) string { return start.Format("2006-01-02") }
