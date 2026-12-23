package networkchange

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const dhcpProfile = `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:19","ipv4":{"mode":"dhcp"}}` + "\n"

type fixture struct {
	t        *testing.T
	manager  *Manager
	root     string
	mu       sync.Mutex
	now      time.Time
	address  string
	stepErr  error
	migrated int
	steps    int
	launched []string
	running  bool
	before   map[string][]byte
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	dir := t.TempDir()
	f := &fixture{t: t, root: filepath.Join(dir, "bootstrap"), now: time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC), address: "192.0.2.10"}
	if err := os.MkdirAll(f.root, 0o700); err != nil {
		t.Fatal(err)
	}
	networkFile := filepath.Join(dir, "20-youeye.network")
	f.write("network-profile.json", dhcpProfile)
	f.write("network-last-good-profile.json", dhcpProfile)
	f.write("network-last-good.network", "[Network]\nDHCP=ipv4\n")
	if err := os.WriteFile(networkFile, []byte("[Network]\nDHCP=ipv4\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f.manager = &Manager{
		Root:        f.root,
		NetworkFile: networkFile,
		Now:         func() time.Time { f.mu.Lock(); defer f.mu.Unlock(); return f.now },
		NetworkStep: func(context.Context) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.steps++
			return f.stepErr
		},
		Migrate: func(context.Context) error { f.mu.Lock(); defer f.mu.Unlock(); f.migrated++; return nil },
		Address: func() string { f.mu.Lock(); defer f.mu.Unlock(); return f.address },
		Launch: func(id string) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.launched = append(f.launched, id)
			return nil
		},
		UnitRunning: func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.running },
		Busy:        func() error { return nil },
		SetUp:       func() bool { return true },
		Poll:        time.Millisecond,
	}
	f.before = f.files()
	return f
}

func (f *fixture) write(name, content string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.root, name), []byte(content), 0o600); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) files() map[string][]byte {
	out := map[string][]byte{}
	for name, path := range f.manager.restoredFiles() {
		raw, err := os.ReadFile(path)
		if err == nil {
			out[name] = raw
		}
	}
	return out
}

// previousBack checks the four previous files are byte-equal to the start.
func (f *fixture) previousBack() {
	f.t.Helper()
	now := f.files()
	if len(now) != len(f.before) {
		f.t.Fatalf("files now %d, before %d", len(now), len(f.before))
	}
	for name, raw := range f.before {
		if string(now[name]) != string(raw) {
			f.t.Fatalf("%s is not the previous one:\n%s\nwant\n%s", name, now[name], raw)
		}
	}
}

func (f *fixture) record() Record {
	f.t.Helper()
	record, err := ReadRecord(f.root)
	if err != nil {
		f.t.Fatal(err)
	}
	return record
}

func (f *fixture) advance(d time.Duration) {
	f.mu.Lock()
	f.now = f.now.Add(d)
	f.mu.Unlock()
}

var static = IPv4{Mode: "static", Address: "192.0.2.50/24", Gateway: "192.0.2.1", DNS: "192.0.2.1"}

// runUntil runs change-run in the background and waits for phase.
func (f *fixture) runUntil(id, phase string) chan error {
	f.t.Helper()
	done := make(chan error, 1)
	go func() { done <- f.manager.Run(context.Background(), id) }()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if record, err := ReadRecord(f.root); err == nil && record.Phase == phase {
			return done
		}
		select {
		case err := <-done:
			f.t.Fatalf("run ended before %s: %v (record %+v)", phase, err, f.record())
		case <-time.After(time.Millisecond):
		}
	}
	f.t.Fatalf("never reached %s: %+v", phase, f.record())
	return done
}

func wait(t *testing.T, done chan error) {
	t.Helper()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not end")
	}
}

func TestPassAndKeep(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	if record.Phase != PhaseApplying || len(f.launched) != 1 || f.launched[0] != record.ID || record.PreviousAddress != "192.0.2.10" || record.UpdatedAt == "" || record.UpdatedAt != record.StartedAt {
		t.Fatalf("start: %+v launched %v", record, f.launched)
	}
	raw, _ := os.ReadFile(filepath.Join(f.root, "network-profile.json"))
	var profile bytes.Buffer
	_ = json.Compact(&profile, raw)
	for _, want := range []string{`"adapter_mac":"02:00:00:00:00:19"`, `"address":"192.0.2.50/24"`, `"dns":["192.0.2.1"]`, `"mode":"static"`} {
		if !strings.Contains(profile.String(), want) {
			t.Fatalf("saved profile lacks %s:\n%s", want, profile.String())
		}
	}
	f.address = "192.0.2.50"
	done := f.runUntil(record.ID, PhaseWaitingKeep)
	waiting := f.record()
	if waiting.NewAddress != "192.0.2.50" || waiting.KeepBy != "2026-12-13T12:05:00Z" || f.migrated != 1 {
		t.Fatalf("waiting: %+v migrated %d", waiting, f.migrated)
	}
	if err := Pending(f.root); !errors.Is(err, ErrPending) {
		t.Fatalf("Pending while waiting = %v", err)
	}
	kept, err := f.manager.Keep()
	if err != nil || kept.Phase != PhaseKept {
		t.Fatalf("keep: %+v %v", kept, err)
	}
	wait(t, done)
	if f.record().Phase != PhaseKept || Pending(f.root) != nil {
		t.Fatalf("after keep: %+v", f.record())
	}
	if _, err := f.manager.Keep(); !isConflict(err, "nothing_pending") {
		t.Fatalf("second keep = %v", err)
	}
}

func TestNoKeepUndoes(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "cli")
	if err != nil {
		t.Fatal(err)
	}
	done := f.runUntil(record.ID, PhaseWaitingKeep)
	f.advance(KeepWindow)
	wait(t, done)
	final := f.record()
	if final.Phase != PhaseUndone || final.ErrorCode != "not_kept" || final.Detail == "" {
		t.Fatalf("not kept: %+v", final)
	}
	f.previousBack()
	if f.steps != 2 || f.migrated != 2 {
		t.Fatalf("steps %d migrated %d, want 2 and 2 (change, undo)", f.steps, f.migrated)
	}
}

func TestFailedCheckPutsPreviousBack(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	f.stepErr = errors.New("exit status 1")
	f.write("network-status.json", `{"phase":"needs_attention","error_code":"route_unavailable"}`)
	if err := f.manager.Run(context.Background(), record.ID); err != nil {
		t.Fatal(err)
	}
	final := f.record()
	if final.Phase != PhaseFailed || final.ErrorCode != "route_unavailable" || !strings.Contains(final.Detail, "gateway") {
		t.Fatalf("failed check: %+v", final)
	}
	f.previousBack()
	if Pending(f.root) != nil {
		t.Fatal("a failed change still pending")
	}
}

func TestFailedMoveUndoes(t *testing.T) {
	f := newFixture(t)
	moves := 0
	f.manager.Migrate = func(context.Context) error {
		moves++
		if moves == 1 {
			return errors.New("Pi-hole did not start")
		}
		return nil
	}
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.manager.Run(context.Background(), record.ID); err != nil {
		t.Fatal(err)
	}
	final := f.record()
	if final.Phase != PhaseUndone || final.ErrorCode != "move_failed" || !strings.Contains(final.Detail, "Pi-hole") {
		t.Fatalf("failed move: %+v", final)
	}
	f.previousBack()
}

func TestKeepInRequest(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static, Keep: true}, "cli")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.manager.Run(context.Background(), record.ID); err != nil {
		t.Fatal(err)
	}
	if final := f.record(); final.Phase != PhaseKept || final.KeepBy != "" {
		t.Fatalf("keep in request: %+v", final)
	}
}

func TestUndoWhileWaiting(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	f.running = true
	done := f.runUntil(record.ID, PhaseWaitingKeep)
	if _, err := f.manager.Undo(); err != nil {
		t.Fatal(err)
	}
	wait(t, done)
	if final := f.record(); final.Phase != PhaseUndone || final.ErrorCode != "undo_requested" {
		t.Fatalf("undo: %+v", final)
	}
	if len(f.launched) != 1 {
		t.Fatalf("undo with the unit running launched again: %v", f.launched)
	}
	f.previousBack()
	if _, err := f.manager.Undo(); !isConflict(err, "nothing_pending") {
		t.Fatalf("second undo = %v", err)
	}
}

func TestUndoWhoseCheckFailsStillLeavesPrevious(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	done := f.runUntil(record.ID, PhaseWaitingKeep)
	f.mu.Lock()
	f.stepErr = errors.New("the router is gone")
	f.mu.Unlock()
	f.advance(KeepWindow + time.Second)
	wait(t, done)
	if final := f.record(); final.Phase != PhaseUndone {
		t.Fatalf("undo: %+v", final)
	}
	f.previousBack()
}

func TestPendingAtStartIsUndone(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	// A power cut while it checks: the unit is gone at the next start.
	if _, err := f.manager.update(record.ID, func(r *Record) error { r.Phase = PhaseChecking; return nil }); err != nil {
		t.Fatal(err)
	}
	f.running = true
	if err := f.manager.RecoverAtStart(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.record().Phase != PhaseChecking {
		t.Fatal("recovered while its unit still runs")
	}
	f.running = false
	if err := f.manager.RecoverAtStart(context.Background()); err != nil {
		t.Fatal(err)
	}
	if final := f.record(); final.Phase != PhaseUndone || final.ErrorCode != "interrupted" {
		t.Fatalf("recover: %+v", final)
	}
	f.previousBack()
	if err := f.manager.RecoverAtStart(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestRefusalsCreateNothing(t *testing.T) {
	cases := map[string]struct {
		setup   func(*fixture)
		request Request
		check   func(error) bool
	}{
		"bad address":       {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.50", Gateway: "192.0.2.1", DNS: "192.0.2.1"}}, fieldIs("address")},
		"network address":   {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.0/24", Gateway: "192.0.2.1", DNS: "192.0.2.1"}}, fieldIs("address")},
		"broadcast":         {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.255/24", Gateway: "192.0.2.1", DNS: "192.0.2.1"}}, fieldIs("address")},
		"prefix 31":         {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.50/31", Gateway: "192.0.2.51", DNS: "192.0.2.1"}}, fieldIs("address")},
		"loopback":          {nil, Request{IPv4: IPv4{Mode: "static", Address: "127.0.0.5/8", Gateway: "127.0.0.1", DNS: "192.0.2.1"}}, fieldIs("address")},
		"gateway elsewhere": {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.50/24", Gateway: "198.51.100.1", DNS: "192.0.2.1"}}, fieldIs("gateway")},
		"gateway is box":    {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.50/24", Gateway: "192.0.2.50", DNS: "192.0.2.1"}}, fieldIs("gateway")},
		"no gateway":        {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.50/24", DNS: "192.0.2.1"}}, fieldIs("gateway")},
		"no dns":            {nil, Request{IPv4: IPv4{Mode: "static", Address: "192.0.2.50/24", Gateway: "192.0.2.1"}}, fieldIs("dns")},
		"mode":              {nil, Request{IPv4: IPv4{Mode: "wifi"}}, fieldIs("mode")},
		"unchanged":         {nil, Request{IPv4: IPv4{Mode: "dhcp"}}, conflictIs("unchanged")},
		"not set up":        {func(f *fixture) { f.manager.SetUp = func() bool { return false } }, Request{IPv4: static}, conflictIs("not_ready")},
		"update running": {func(f *fixture) {
			f.manager.Busy = func() error { return errors.New("A System update is running.") }
		}, Request{IPv4: static}, conflictIs("busy")},
		"pending": {func(f *fixture) {
			f.write(recordName, `{"schema":"youeye.network-change.v1","id":"x","phase":"waiting_keep"}`)
		}, Request{IPv4: static}, conflictIs("pending")},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			if c.setup != nil {
				c.setup(f)
			}
			_, err := f.manager.Start(c.request, "settings")
			if !c.check(err) {
				t.Fatalf("Start = %v", err)
			}
			if name != "pending" {
				if _, statErr := os.Stat(RecordPath(f.root)); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatal("a refused change left a record")
				}
			}
			if len(f.launched) != 0 {
				t.Fatal("a refused change launched")
			}
			f.previousBack()
		})
	}
}

func TestSameStaticIsUnchanged(t *testing.T) {
	f := newFixture(t)
	f.write("network-profile.json", `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"static","address":"192.0.2.50/24","gateway":"192.0.2.1","dns":["192.0.2.1"]}}`)
	if _, err := f.manager.Start(Request{IPv4: IPv4{Mode: "static", Address: " 192.0.2.50/24", Gateway: "192.0.2.1", DNS: "192.0.2.1"}}, "cli"); !isConflict(err, "unchanged") {
		t.Fatalf("same static = %v", err)
	}
	if _, err := f.manager.Start(Request{IPv4: IPv4{Mode: "dhcp"}}, "cli"); err != nil {
		t.Fatalf("static to dhcp = %v", err)
	}
}

func TestLaunchFailurePutsPreviousBack(t *testing.T) {
	f := newFixture(t)
	f.manager.Launch = func(string) error { return errors.New("systemd-run: unit exists") }
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err == nil || record.Phase != PhaseFailed {
		t.Fatalf("launch failure: %+v %v", record, err)
	}
	f.previousBack()
	if Pending(f.root) != nil {
		t.Fatal("a change that never started is pending")
	}
}

func TestAbsentPreviousFilesAreRemovedAgain(t *testing.T) {
	f := newFixture(t)
	if err := os.Remove(filepath.Join(f.root, "network-last-good-profile.json")); err != nil {
		t.Fatal(err)
	}
	f.before = f.files()
	record, err := f.manager.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	// The boot network step writes the last-good profile when the check passes.
	f.write("network-last-good-profile.json", "{}")
	done := f.runUntil(record.ID, PhaseWaitingKeep)
	f.advance(KeepWindow)
	wait(t, done)
	f.previousBack()
	if record.View().AbsentFiles != nil {
		t.Fatal("the view shows the file list")
	}
}

func TestValidateCanonical(t *testing.T) {
	got, err := Validate(IPv4{Mode: "static", Address: "192.168.1.050/24", Gateway: " 192.168.1.1 ", DNS: "1.1.1.1"})
	if err == nil {
		t.Fatalf("leading zeros accepted: %+v", got)
	}
	got, err = Validate(IPv4{Mode: "static", Address: "10.0.0.5/8", Gateway: "10.0.0.1", DNS: "10.0.0.1"})
	if err != nil || got.Address != "10.0.0.5/8" {
		t.Fatalf("10/8: %+v %v", got, err)
	}
	got, err = Validate(IPv4{Mode: "dhcp", Address: "x"})
	if err != nil || got != (IPv4{Mode: "dhcp"}) {
		t.Fatalf("dhcp extras: %+v %v", got, err)
	}
}

func fieldIs(field string) func(error) bool {
	return func(err error) bool {
		var fe *FieldError
		return errors.As(err, &fe) && fe.Field == field
	}
}

func conflictIs(code string) func(error) bool {
	return func(err error) bool { return isConflict(err, code) }
}

func isConflict(err error, code string) bool {
	var conflict *ConflictError
	return errors.As(err, &conflict) && conflict.Code == code
}

// An undo that cannot put the previous files back stays undoing: pending (so
// updates stay refused), and the guard's next pass finishes it.
func TestUndoThatCannotRestoreStaysPending(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static}, "cli")
	if err != nil {
		t.Fatal(err)
	}
	done := f.runUntil(record.ID, PhaseWaitingKeep)
	copies := filepath.Join(f.root, copiesName)
	hidden := copies + ".hidden"
	if err := os.Rename(copies, hidden); err != nil {
		t.Fatal(err)
	}
	f.advance(KeepWindow)
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("an undo without its copies ended without an error")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run never ended")
	}
	if got := f.record(); got.Phase != PhaseUndoing || got.ErrorCode != "not_kept" {
		t.Fatalf("after a failed restore: %+v", got)
	}
	if !errors.Is(Pending(f.root), ErrPending) {
		t.Fatal("a change whose files are not back is not pending")
	}
	if err := os.Rename(hidden, copies); err != nil {
		t.Fatal(err)
	}
	if err := f.manager.RecoverAtStart(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := f.record(); got.Phase != PhaseUndone || got.ErrorCode != "not_kept" || got.Detail != Reason("not_kept") {
		t.Fatalf("the guard's pass: %+v (keeps the first reason)", got)
	}
	f.previousBack()
}

func TestKeepAfterTheDeadlineIsRefused(t *testing.T) {
	f := newFixture(t)
	f.manager.Poll = time.Hour // the unit does not notice the deadline first
	record, err := f.manager.Start(Request{IPv4: static}, "cli")
	if err != nil {
		t.Fatal(err)
	}
	f.runUntil(record.ID, PhaseWaitingKeep)
	f.advance(KeepWindow)
	var conflict *ConflictError
	if _, err := f.manager.Keep(); !errors.As(err, &conflict) || conflict.Code != "nothing_pending" {
		t.Fatalf("keep after keep_by: %v", err)
	}
}

// A change the guard took over (its unit looked gone) is never overwritten by
// the unit's next step.
func TestRunStopsWhenThePhaseMovedOn(t *testing.T) {
	f := newFixture(t)
	record, err := f.manager.Start(Request{IPv4: static, Keep: true}, "cli")
	if err != nil {
		t.Fatal(err)
	}
	f.manager.Migrate = func(context.Context) error {
		_, err := f.manager.update(record.ID, func(r *Record) error {
			r.Phase, r.ErrorCode, r.Detail = PhaseUndone, "interrupted", Reason("interrupted")
			return nil
		})
		return err
	}
	if err := f.manager.Run(context.Background(), record.ID); !errors.Is(err, errPhaseChanged) {
		t.Fatalf("run over a moved-on change: %v", err)
	}
	if got := f.record(); got.Phase != PhaseUndone || got.Decision == "keep" {
		t.Fatalf("overwritten: %+v", got)
	}
}

func TestSavedProfileWithTwoDNSIsNotTheSame(t *testing.T) {
	f := newFixture(t)
	two := `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:19","ipv4":{"mode":"static","address":"192.0.2.50/24","gateway":"192.0.2.1","dns":["192.0.2.1","192.0.2.2"]}}` + "\n"
	f.write("network-profile.json", two)
	if _, err := f.manager.Start(Request{IPv4: static}, "cli"); err != nil {
		t.Fatalf("one DNS over a saved two is a change: %v", err)
	}
}

func TestWiFiChange(t *testing.T) {
	for _, how := range []string{"keep", "undo", "timeout", "restart", "first-boot", "failed", "ethernet"} {
		t.Run(how, func(t *testing.T) {
			f := newFixture(t)
			m := f.manager
			m.NewWiFi = func(c wifi.Credentials) (wifi.Profile, error) {
				return wifi.Profile{Schema: "youeye.wifi.v1", MAC: "02:00:00:00:00:01", Credentials: c}, c.Validate()
			}
			prior := `{"schema":"youeye.wifi.v1","adapter_mac":"02:00:00:00:00:01","ssid":"prior","password":"prior-secret"}`
			f.write(wifi.ProfileName, prior)
			req := Request{IPv4: IPv4{Mode: "dhcp"}, WiFi: &wifi.Credentials{SSID: "next", Password: "next-secret"}}
			if how == "ethernet" {
				req.WiFi = nil
			}
			by := "settings"
			if how == "first-boot" {
				m.SetUp = func() bool { return false }
				by = "console"
			}
			r, err := m.Start(req, by)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := m.Start(req, "settings"); err == nil {
				t.Fatal("accepted duplicate")
			}
			if err := Pending(f.root); err == nil {
				t.Fatal("admitted update")
			}
			if raw, _ := os.ReadFile(RecordPath(f.root)); bytes.Contains(raw, []byte("secret")) {
				t.Fatal("credential in record")
			}
			if raw, _ := os.ReadFile(filepath.Join(f.root, "network-profile.json")); how != "ethernet" && string(raw) != dhcpProfile {
				t.Fatal("changed Ethernet")
			}
			if how == "failed" {
				f.stepErr = errors.New("association failed")
				if err = m.Run(context.Background(), r.ID); err != nil {
					t.Fatal(err)
				}
			} else if how == "restart" || how == "first-boot" {
				if err = m.RestoreBeforeDHCP(); err != nil {
					t.Fatal(err)
				}
				if how == "first-boot" && Pending(f.root) != nil {
					t.Fatal("interrupted console change blocks first deployment")
				}
				if err = m.RecoverAtStart(context.Background()); err != nil {
					t.Fatal(err)
				}
			} else {
				done := f.runUntil(r.ID, PhaseWaitingKeep)
				switch how {
				case "keep", "ethernet":
					_, err = m.Keep()
				case "undo":
					_, err = m.Undo()
				case "timeout":
					f.advance(KeepWindow + time.Second)
				}
				if err != nil {
					t.Fatal(err)
				}
				wait(t, done)
			}
			p, err := wifi.Load(f.root)
			if how == "ethernet" {
				if !os.IsNotExist(err) {
					t.Fatal("retained credentials")
				}
			} else if err != nil || (how == "keep") != (p.SSID == "next") {
				t.Fatal("wrong profile")
			}
			if _, err := os.Stat(filepath.Join(f.root, wifiRollback)); !os.IsNotExist(err) {
				t.Fatal("stale copy")
			}
		})
	}
}

func TestMissingRequiredWiFiSnapshotBlocksRecovery(t *testing.T) {
	f := newFixture(t)
	f.manager.NewWiFi = wifi.New
	f.write(wifi.ProfileName, `{"schema":"youeye.wifi.v1","password":"previous"}`)
	if _, err := f.manager.Start(Request{IPv4: IPv4{Mode: "dhcp"}}, "settings"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(f.root, wifiRollback)); err != nil {
		t.Fatal(err)
	}
	if f.manager.RestoreBeforeDHCP() == nil || f.manager.RecoverAtStart(context.Background()) == nil || Pending(f.root) == nil {
		t.Fatal("missing credential snapshot was ignored")
	}
}

func TestOlderSystemWiredChangeLeavesWiFiAlone(t *testing.T) {
	f := newFixture(t)
	f.write(wifi.ProfileName, "saved")
	r, err := f.manager.Start(Request{IPv4: static, Keep: true}, "cli")
	if err != nil {
		t.Fatal(err)
	}
	if err = f.manager.Run(context.Background(), r.ID); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(f.root, wifi.ProfileName)); err != nil || string(data) != "saved" {
		t.Fatal("future profile changed")
	}
}

// An older manager drops unknown fields, and can even replace the wired
// snapshots and record again before the Wi-Fi capable slot returns.
func TestOlderSlotFinalizedInterruptedChange(t *testing.T) {
	for _, wasWireless := range []bool{true, false} {
		f := newFixture(t)
		m := f.manager
		m.NewWiFi = func(c wifi.Credentials) (wifi.Profile, error) {
			return wifi.Profile{Schema: "youeye.wifi.v1", MAC: "02:00:00:00:00:01", Credentials: c}, c.Validate()
		}
		req := Request{IPv4: IPv4{Mode: "dhcp"}}
		prior := `{"schema":"youeye.wifi.v1","adapter_mac":"02:00:00:00:00:01","ssid":"prior","password":"prior-secret"}`
		if wasWireless {
			f.write(wifi.ProfileName, prior)
		} else {
			req.WiFi = &wifi.Credentials{SSID: "next", Password: "next-secret"}
		}
		r, err := m.Start(req, "settings")
		if err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(filepath.Join(f.root, wifiRollback)); err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("rollback permissions")
		}
		old, _ := json.Marshal(Record{ID: r.ID, Schema: Schema, Phase: PhaseUndone})
		f.write(recordName, string(old))
		if err := os.RemoveAll(filepath.Join(f.root, copiesName)); err != nil {
			t.Fatal(err)
		}
		if err := m.RestoreBeforeDHCP(); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(f.root, wifi.ProfileName))
		if wasWireless && string(data) != prior || !wasWireless && !os.IsNotExist(err) {
			t.Fatal("lost confirmed transport")
		}
		if _, err := os.Stat(filepath.Join(f.root, wifiRollback)); !os.IsNotExist(err) {
			t.Fatal("rollback file retained")
		}
	}
}

func TestSecretTemporaryCleanup(t *testing.T) {
	for _, stage := range []string{"no-record", "startup", "boot", "keep"} {
		t.Run(stage, func(t *testing.T) {
			f := newFixture(t)
			m := f.manager
			if stage != "no-record" {
				m.NewWiFi = wifi.New
				f.write(wifi.ProfileName, `{"password":"previous"}`)
				r, err := m.Start(Request{IPv4: IPv4{Mode: "dhcp"}}, "settings")
				if err != nil {
					t.Fatal(err)
				}
				if stage == "keep" {
					r.Phase = PhaseWaitingKeep
					r.KeepBy = f.now.Add(KeepWindow).Format(time.RFC3339)
					if err := m.write(r); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := os.MkdirAll(filepath.Join(f.root, copiesName), 0700); err != nil {
				t.Fatal(err)
			}
			names := []string{".wifi.json.123456", ".wifi.json.rollback.123", "network-change/.wifi.json.123456", "wifi.json.tmp"}
			for _, name := range names {
				f.write(name, "secret")
			}
			f.write("wifi-status.json", "status")
			var err error
			switch stage {
			case "boot":
				err = m.RestoreBeforeDHCP()
			case "keep":
				_, err = m.Keep()
			default:
				err = m.RecoverAtStart(context.Background())
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range names {
				if _, err := os.Stat(filepath.Join(f.root, name)); !os.IsNotExist(err) {
					t.Fatal(name)
				}
			}
			if _, err := os.Stat(filepath.Join(f.root, "wifi-status.json")); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestCleanupFailureDoesNotReverseKeep(t *testing.T) {
	f := newFixture(t)
	m := f.manager
	r, err := m.Start(Request{IPv4: static}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	r.Phase = PhaseWaitingKeep
	r.KeepBy = f.now.Add(KeepWindow).Format(time.RFC3339)
	if err := m.write(r); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(f.root, ".wifi.json.abandoned")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	f.write(".wifi.json.abandoned/content", "fixture")
	logged := false
	m.Log = func(string, ...any) { logged = true }
	if kept, err := m.Keep(); err != nil || kept.Phase != PhaseKept || !logged {
		t.Fatal("cleanup failure masked durable Keep", err)
	}
	if err := os.Remove(filepath.Join(dir, "content")); err != nil {
		t.Fatal(err)
	}
	if err := m.RecoverAtStart(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("no cleanup retry")
	}
}

func TestRestoreOriginalTransportSnapshot(t *testing.T) {
	f := newFixture(t)
	if err := os.Mkdir(filepath.Join(f.root, copiesName), 0700); err != nil {
		t.Fatal(err)
	}
	f.write(filepath.Join(copiesName, wifi.ProfileName), "previous")
	if err := f.manager.restoreTransport(Record{Phase: PhaseApplying, PreviousWiFi: true}); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(f.root, wifi.ProfileName)); err != nil || string(b) != "previous" {
		t.Fatal("previous snapshot")
	}
	if err := f.manager.restoreTransport(Record{Phase: PhaseApplying, WiFi: true, AbsentFiles: []string{wifi.ProfileName}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(f.root, wifi.ProfileName)); !os.IsNotExist(err) {
		t.Fatal("previous Ethernet")
	}
}

// The old System knows only Ethernet. A later wired edit can replace both
// the change record and its copies before a capable System boots again.
func replaceWithOldWiredEdit(t *testing.T, f *fixture) {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(f.root, copiesName)); err != nil {
		t.Fatal(err)
	}
	f.write("network-profile.json", `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"static","address":"192.0.2.50/24","gateway":"192.0.2.1","dns":["192.0.2.1"]}}`)
	raw, _ := json.Marshal(Record{Schema: Schema, ID: "wired-edit", Phase: PhaseKept, Requested: static})
	f.write(recordName, string(raw))
}

func TestTransportSurvivesOlderSlotEdit(t *testing.T) {
	for _, tc := range []struct{ from, to string }{
		{"prior", ""}, {"", "next"}, {"prior", "next"},
	} {
		for _, decision := range []string{"interrupted", "staged", "kept"} {
			t.Run(tc.from+"-to-"+tc.to+"/"+decision, func(t *testing.T) {
				f := newFixture(t)
				m := f.manager
				m.NewWiFi = func(c wifi.Credentials) (wifi.Profile, error) {
					return wifi.Profile{Schema: "youeye.wifi.v1", MAC: "02:00:00:00:00:01", Credentials: c}, c.Validate()
				}
				if tc.from != "" {
					p, _ := m.NewWiFi(wifi.Credentials{SSID: tc.from, Password: "prior-secret"})
					raw, _ := json.Marshal(p)
					f.write(wifi.ProfileName, string(raw))
				}
				req := Request{IPv4: IPv4{Mode: "dhcp"}}
				if tc.to != "" {
					req.WiFi = &wifi.Credentials{SSID: tc.to, Password: "next-secret"}
				}
				r, err := m.Start(req, "settings")
				if err != nil {
					t.Fatal(err)
				}
				r.Phase = PhaseWaitingKeep
				r.KeepBy = f.now.Add(KeepWindow).Format(time.RFC3339)
				if err := m.write(r); err != nil {
					t.Fatal(err)
				}
				want := tc.from
				if decision == "staged" {
					// The user chose Keep but the atomic rename has not happened.
					f.write(wifiStage, "staged")
					f.write(wifiKeep, r.ID)
				}
				if decision == "kept" {
					// Simulate a stop between publishing Keep and unlinking
					// the old snapshot by putting those same bytes back.
					raw, err := os.ReadFile(filepath.Join(f.root, wifiRollback))
					if err != nil {
						t.Fatal(err)
					}
					if _, err := m.Keep(); err != nil {
						t.Fatal(err)
					}
					f.write(wifiRollback, string(raw))
					want = tc.to
				}
				replaceWithOldWiredEdit(t, f)
				if err := m.RestoreBeforeDHCP(); err != nil {
					t.Fatal(err)
				}
				if err := m.RecoverAtStart(context.Background()); err != nil {
					t.Fatal(err)
				}
				got, err := wifi.Load(f.root)
				if want == "" && !os.IsNotExist(err) || want != "" && (err != nil || got.SSID != want) {
					t.Fatalf("wanted %q, got %q (%v)", want, got.SSID, err)
				}
				if _, saved, err := m.savedProfile(); err != nil || !same(saved, static) {
					t.Fatal("lost later Ethernet edit", err)
				}
				if _, err := os.Stat(filepath.Join(f.root, wifiRollback)); !os.IsNotExist(err) {
					t.Fatal("rollback retained")
				}
			})
		}
	}
}

func TestFailedKeepPublicationIsNotConfirmed(t *testing.T) {
	f := newFixture(t)
	m := f.manager
	m.NewWiFi = wifi.New
	f.write(wifi.ProfileName, `{"password":"previous"}`)
	r, err := m.Start(Request{IPv4: IPv4{Mode: "dhcp"}}, "settings")
	if err != nil {
		t.Fatal(err)
	}
	r.Phase = PhaseWaitingKeep
	r.KeepBy = f.now.Add(KeepWindow).Format(time.RFC3339)
	if err := m.write(r); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(f.root, wifiKeep), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Keep(); err == nil {
		t.Fatal("reported success without publishing Keep")
	}
	if current, err := ReadRecord(f.root); err != nil || current.Phase != PhaseWaitingKeep {
		t.Fatal(current, err)
	}
	if err := os.Remove(filepath.Join(f.root, wifiKeep)); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Keep(); err != nil {
		t.Fatal(err)
	}
	if current, err := ReadRecord(f.root); err != nil || current.Phase != PhaseKept {
		t.Fatal(current, err)
	}
	if kept, err := m.transportKept(r.ID); err != nil || !kept {
		t.Fatal("Keep retry missing", err)
	}
}
