package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// fakeBox is a box as the nightly job sees it: a clock, the settings, the installed release, the System requests
// and the channel.
type fakeBox struct {
	// duringCheck runs while the channel is read (work that starts meanwhile).
	duringCheck func()
	t           *testing.T
	now         time.Time
	settings    autoupdate.Settings
	zone        *time.Location
	setup       bool
	installed   string
	digest      string
	requests    map[string]*systemAutoRequest
	current     string // journal.json's request
	channel     api.CoreUpdateCandidate
	checkErr    error
	checks      int
	actions     []string
	busy        string
	backup      bool
	// probes, when set, are the job's busy check (the live one, on fixtures) instead of busy and backup.
	probes *systemAutoBusyProbes
	// cancelFails: how many cancels fail before one is taken.
	cancelFails int
	ids         int
	logs        []string
	path        string
}

func newFakeBox(t *testing.T) *fakeBox {
	zone, _ := time.LoadLocation("Australia/Melbourne")
	box := &fakeBox{t: t, zone: zone, setup: true, installed: "0.6.20", digest: digest("0.6.20"),
		settings: autoupdate.Settings{System: true, Apps: true, Window: autoupdate.DefaultWindow, Zone: "Australia/Melbourne"},
		requests: map[string]*systemAutoRequest{}, path: filepath.Join(t.TempDir(), "state", "updates", "system-auto.json")}
	box.at("2026-12-10 12:00")
	box.channel = api.CoreUpdateCandidate{Release: releasecache.CoreRelease{Version: "0.6.20"}, ManifestSHA256: box.digest}
	return box
}

func digest(version string) string { return fmt.Sprintf("%064x", []byte(version)) }

func (b *fakeBox) at(value string) {
	moment, err := time.ParseInLocation("2006-01-02 15:04", value, b.zone)
	if err != nil {
		b.t.Fatal(err)
	}
	b.now = moment
}

func (b *fakeBox) offer(version string, restart bool) {
	b.channel = api.CoreUpdateCandidate{Release: releasecache.CoreRelease{Version: version}, ManifestSHA256: digest(version), RestartRequired: restart}
}

func (b *fakeBox) job() systemAutoJob {
	return systemAutoJob{deps: systemAutoDeps{
		now:       func() time.Time { return b.now },
		settings:  func() (autoupdate.Settings, *time.Location) { return b.settings, b.zone },
		setupDone: func() bool { return b.setup },
		core: func() (systemAutoCore, error) {
			out := systemAutoCore{InstalledVersion: b.installed, InstalledDigest: b.digest}
			if request, ok := b.requests[b.current]; ok {
				copy := *request
				out.Current = &copy
			}
			return out, nil
		},
		request: func(id string) (systemAutoRequest, error) {
			if request, ok := b.requests[id]; ok {
				return *request, nil
			}
			return systemAutoRequest{}, os.ErrNotExist
		},
		busy: func() (string, bool) {
			if b.probes != nil {
				return b.probes.busy()
			}
			return b.busy, b.backup
		},
		check: func(context.Context) (api.CoreUpdateCandidate, error) {
			b.checks++
			if b.duringCheck != nil {
				b.duringCheck()
			}
			return b.channel, b.checkErr
		},
		submit: func(_ context.Context, action string, request api.CoreUpdateRequest) error {
			b.actions = append(b.actions, action+" "+request.RequestID)
			switch action {
			case "stage":
				b.requests[request.RequestID] = &systemAutoRequest{RequestID: request.RequestID, ManifestSHA256: request.ManifestSHA256,
					Phase: "prepared", FromVersion: b.installed, TargetVersion: b.channel.Release.Version, RestartRequired: b.channel.RestartRequired, PreparationOnly: true}
				b.current = request.RequestID
			case "activate":
				b.requests[request.RequestID].ActivationRequested = true
			case "cancel":
				if b.cancelFails > 0 {
					b.cancelFails--
					return fmt.Errorf("core update is pruning finished requests")
				}
				r := b.requests[request.RequestID]
				r.Phase, r.Complete = "cancelled", true
			}
			return nil
		},
		newID: func() string { b.ids++; return fmt.Sprintf("id%d", b.ids) },
		path:  b.path,
		logf: func(_ slog.Level, format string, args ...any) {
			b.logs = append(b.logs, fmt.Sprintf(format, args...))
		},
	}}
}

func (b *fakeBox) tick() systemAutoRecord {
	b.t.Helper()
	b.job().tick(context.Background())
	return b.record()
}

func (b *fakeBox) record() systemAutoRecord {
	b.t.Helper()
	raw, err := os.ReadFile(b.path)
	if os.IsNotExist(err) {
		return systemAutoRecord{}
	}
	if err != nil {
		b.t.Fatal(err)
	}
	var record systemAutoRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		b.t.Fatal(err)
	}
	return record
}

// commit finishes the current request as the coordinator does.
func (b *fakeBox) finishCurrent(phase string) {
	r := b.requests[b.current]
	r.Phase, r.Complete = phase, true
	if phase == "committed" {
		b.installed, b.digest = r.TargetVersion, r.ManifestSHA256
	}
}

func TestSystemAutoOutsideTheWindowDoesNothing(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	for _, moment := range []string{"2026-12-10 12:00", "2026-12-11 02:59", "2026-12-11 05:00", "2026-12-11 23:00"} {
		box.at(moment)
		box.tick()
	}
	if box.checks != 0 || len(box.actions) != 0 {
		t.Fatalf("checks %d actions %v", box.checks, box.actions)
	}
	// 03:00 in Melbourne is 16:00 UTC the day before: the box's zone, not the host clock's, decides.
	box.now = time.Date(2026, 12, 10, 16, 5, 0, 0, time.UTC)
	box.tick()
	if len(box.actions) != 1 || !strings.HasPrefix(box.actions[0], "stage auto-") {
		t.Fatalf("actions %v", box.actions)
	}
}

func TestSystemAutoInstallsAServiceUpdateInsideTheWindow(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:01")
	record := box.tick()
	if record.Current == nil || record.Current.TargetVersion != "0.6.21" || record.Current.FromVersion != "0.6.20" || record.Held != nil {
		t.Fatalf("record %+v", record)
	}
	id := record.Current.RequestID
	// Applying: nothing more, and no second request.
	box.requests[id].Phase = "applying"
	box.at("2026-12-11 03:02")
	if record = box.tick(); record.Current.Phase != "applying" || len(box.actions) != 1 {
		t.Fatalf("record %+v actions %v", record, box.actions)
	}
	box.finishCurrent("committed")
	box.at("2026-12-11 03:10")
	record = box.tick()
	if record.Current != nil || len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultInstalled || record.Attempts[0].FinishedAt == "" {
		t.Fatalf("record %+v", record)
	}
	// It looked again at once (a stepping stone may lead on): the box is up to date now.
	if box.checks != 2 || record.LastCheck == nil || record.LastCheck.Result != "up-to-date" || len(box.actions) != 1 {
		t.Fatalf("checks %d record %+v actions %v", box.checks, record.LastCheck, box.actions)
	}
	// Up to date: the channel is asked again only after 30 minutes.
	box.at("2026-12-11 03:20")
	box.tick()
	box.at("2026-12-11 03:41")
	box.tick()
	if box.checks != 3 {
		t.Fatalf("checks %d", box.checks)
	}
}

func TestSystemAutoActivatesAnImagePartOnlyWithThirtyMinutesLeft(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", true)
	// 04:35: an update that restarts the box doesn't start with 25 minutes left.
	box.at("2026-12-11 04:35")
	record := box.tick()
	if len(box.actions) != 0 || record.Held == nil || record.Held.Code != autoHeldWindowShort || record.Held.Night != "2026-12-11" {
		t.Fatalf("actions %v record %+v", box.actions, record.Held)
	}
	box.at("2026-12-12 03:00")
	record = box.tick()
	id := record.Current.RequestID
	// Staged slowly: the coordinator waits at awaiting-restart at 04:40.
	box.requests[id].Phase = "awaiting-restart"
	box.at("2026-12-12 04:40")
	record = box.tick()
	if len(box.actions) != 1 || record.Held == nil || record.Held.Code != autoHeldWaitingRestart {
		t.Fatalf("activated with 20 minutes left: %v %+v", box.actions, record.Held)
	}
	// The staged slot waits; the next night it is activated at the start of the window, without a new check.
	checks := box.checks
	box.at("2026-12-13 03:00")
	record = box.tick()
	if len(box.actions) != 2 || box.actions[1] != "activate "+id || record.Current.ActivatedAt == "" || record.Held != nil || box.checks != checks {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
	box.at("2026-12-13 03:01")
	box.tick()
	if len(box.actions) != 2 {
		t.Fatalf("activated twice: %v", box.actions)
	}
	box.finishCurrent("committed")
	box.at("2026-12-13 03:09")
	record = box.tick()
	if len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultInstalled || !record.Attempts[0].RestartRequired {
		t.Fatalf("record %+v", record)
	}
}

func TestSystemAutoNeverRetriesAFailedTargetButTriesANewerOne(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	record := box.tick()
	// Recovery took over from a step left started: it is the step that stopped the update, with its reason.
	r := box.requests[record.Current.RequestID]
	r.StoppedStep, r.StoppedEvidence = "apply-spine", "health check failed"
	box.finishCurrent("rolled-back")
	box.at("2026-12-11 03:20")
	record = box.tick()
	if len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultRolledBack || record.Attempts[0].Reason != "health check failed" ||
		record.Attempts[0].Step != "apply-spine" || len(record.Failed) != 1 {
		t.Fatalf("record %+v", record)
	}
	box.at("2026-12-12 03:00")
	record = box.tick()
	if len(box.actions) != 1 || record.Held == nil || record.Held.Code != autoHeldFailedBefore || record.Held.Detail != "0.6.21" {
		t.Fatalf("retried: %v %+v", box.actions, record.Held)
	}
	// Installed by hand since: the box is up to date and nothing is held any more.
	box.installed, box.digest = "0.6.21", digest("0.6.21")
	box.at("2026-12-12 03:40")
	if record = box.tick(); record.Held != nil || record.LastCheck.Result != "up-to-date" {
		t.Fatalf("held %+v check %+v", record.Held, record.LastCheck)
	}
	box.offer("0.6.22", false)
	box.at("2026-12-13 03:00")
	record = box.tick()
	if len(box.actions) != 2 || record.Current == nil || record.Current.TargetVersion != "0.6.22" {
		t.Fatalf("newer release not tried: %v %+v", box.actions, record)
	}
}

// An update undone because the box had no network address after its restart is tried again the next night: the
// release is not at fault (a router that answered DHCP too late).
func TestSystemAutoRetriesAnUpdateUndoneForNoAddress(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	record := box.tick()
	r := box.requests[record.Current.RequestID]
	r.StoppedStep = "authenticated-health"
	r.StoppedEvidence = "the box had no network address for 5 minutes after its restart (assigned DNS host address unavailable)"
	box.finishCurrent("rolled-back")
	box.at("2026-12-11 03:20")
	record = box.tick()
	if len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultRolledBack || len(record.Failed) != 0 ||
		record.Attempts[0].Reason != "the box had no network address for 5 minutes after its restart; it will try again" {
		t.Fatalf("record %+v", record)
	}
	box.at("2026-12-11 03:40")
	if box.tick(); len(box.actions) != 1 {
		t.Fatalf("tried again the same night: %v", box.actions)
	}
	box.at("2026-12-12 03:00")
	record = box.tick()
	if len(box.actions) != 2 || record.Current == nil || record.Current.TargetVersion != "0.6.21" {
		t.Fatalf("not tried again the next night: %v %+v", box.actions, record)
	}
}

// A release undone for no address three nights in a row may itself lose the address: the job stops trying it.
func TestSystemAutoStopsAfterThreeNightsWithoutAnAddress(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	var record systemAutoRecord
	for night, day := range []string{"2026-12-11", "2026-12-12", "2026-12-13"} {
		box.at(day + " 03:00")
		record = box.tick()
		if record.Current == nil {
			t.Fatalf("night %d not tried: %+v", night+1, record)
		}
		r := box.requests[record.Current.RequestID]
		r.StoppedStep = "authenticated-health"
		r.StoppedEvidence = "the box had no network address for 5 minutes after its restart (assigned DNS host address unavailable)"
		box.finishCurrent("rolled-back")
		box.at(day + " 03:20")
		record = box.tick()
	}
	last := record.Attempts[len(record.Attempts)-1]
	if len(record.Attempts) != 3 || len(record.Failed) != 1 ||
		last.Reason != "the box had no network address for 5 minutes after its restart, 3 nights in a row; it is not tried again by itself" {
		t.Fatalf("record %+v", record)
	}
	if record.Attempts[1].Reason != "the box had no network address for 5 minutes after its restart; it will try again" {
		t.Fatalf("second night %+v", record.Attempts[1])
	}
	box.at("2026-12-14 03:00")
	if record = box.tick(); record.Current != nil || len(box.actions) != 3 {
		t.Fatalf("tried a fourth night: %v %+v", box.actions, record)
	}
}

// The owner's own install undone for no address does not shut the release out either.
func TestSystemAutoRetriesAnOwnerUpdateUndoneForNoAddress(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.requests["update-owner"] = &systemAutoRequest{RequestID: "update-owner", ManifestSHA256: digest("0.6.21"), Phase: "rolled-back", Complete: true, TargetVersion: "0.6.21",
		StoppedStep: "authenticated-health", StoppedEvidence: "the box had no network address for 7 minutes after its restart (assigned DNS host address unavailable)"}
	box.current = "update-owner"
	box.at("2026-12-11 03:00")
	record := box.tick()
	if len(record.Failed) != 0 || len(box.actions) != 1 {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
}

func TestSystemAutoLeavesAnOwnerRequestAlone(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.requests["update-owner"] = &systemAutoRequest{RequestID: "update-owner", Phase: "applying", TargetVersion: "0.6.21"}
	box.current = "update-owner"
	box.at("2026-12-11 03:00")
	record := box.tick()
	if box.checks != 0 || len(box.actions) != 0 || record.Held == nil || record.Held.Code != autoHeldOwnerRequest {
		t.Fatalf("checks %d actions %v held %+v", box.checks, box.actions, record.Held)
	}
	box.requests["update-owner"].Phase = "awaiting-restart"
	box.at("2026-12-11 03:30")
	record = box.tick()
	if len(box.actions) != 0 || record.Held.Code != autoHeldAwaitRestart {
		t.Fatalf("an owner's staged release was activated: %v %+v", box.actions, record.Held)
	}
	// Once it has ended, the job goes on.
	box.finishCurrent("committed")
	box.offer("0.6.22", false)
	box.at("2026-12-11 03:31")
	box.tick()
	if len(box.actions) != 1 {
		t.Fatalf("actions %v", box.actions)
	}
}

func TestSystemAutoSwitchOffSetupAndBusyWork(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	box.settings.System = false
	box.tick()
	box.settings.System = true
	box.setup = false
	record := box.tick()
	if record.Held == nil || record.Held.Code != autoHeldSetup {
		t.Fatalf("held %+v", record.Held)
	}
	box.setup = true
	box.backup = true
	if record = box.tick(); record.Held.Code != autoHeldBackup {
		t.Fatalf("held %+v", record.Held)
	}
	box.backup = false
	box.busy = "unfinished app update must complete recovery before System activation"
	if record = box.tick(); record.Held.Code != autoHeldBusy || record.Held.Detail != box.busy {
		t.Fatalf("held %+v", record.Held)
	}
	if box.checks != 0 || len(box.actions) != 0 {
		t.Fatalf("checks %d actions %v", box.checks, box.actions)
	}
	// The work ends inside the window: the job goes on.
	box.busy = ""
	box.at("2026-12-11 03:40")
	if record = box.tick(); record.Current == nil || record.Held != nil {
		t.Fatalf("record %+v", record)
	}
}

// The live busy check on fixtures: an app update that finished 2 minutes ago, a lifecycle lock held by app work
// and a running Incus operation each keep the night's update from starting (as seen on a box: it started in the same
// second as an app update and its checkpoint failed on a container that was still starting); once the update is
// 6 minutes behind and nothing else runs, it starts.
func TestSystemAutoWaitsForAppWorkToSettle(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	lifecycle := filepath.Join(t.TempDir(), "app-updates")
	if err := os.MkdirAll(filepath.Join(lifecycle, "operations"), 0700); err != nil {
		t.Fatal(err)
	}
	finished := box.now.Add(-2 * time.Minute).UTC().Format(time.RFC3339Nano)
	operation := `{"schema":"youeye.app-update.v1","appId":"immich","phase":"cleanup","cleanupComplete":true,"updatedAt":"` + finished +
		`","commit":{"metadataAfterSHA256":"` + strings.Repeat("a", 64) + `","verifiedAt":"` + finished + `"}}`
	if err := os.WriteFile(filepath.Join(lifecycle, "operations", "op1.json"), []byte(operation), 0600); err != nil {
		t.Fatal(err)
	}
	barrier := systemupdate.CoreLifecycleBarrier{Root: lifecycle}
	backupLock := filepath.Join(t.TempDir(), ".operation.flock")
	incus := error(nil)
	looks := 0
	box.probes = &systemAutoBusyProbes{
		now:          func() time.Time { return box.now },
		backupHeld:   func() bool { return backupLockHeld(backupLock) },
		quiescent:    barrier.Quiescent,
		lastAppWork:  barrier.LastAppUpdateFinished,
		platformIdle: func() (bool, error) { return api.PlatformIdle(barrier, backupLock) },
		incusIdle:    func(context.Context) error { looks++; return incus },
		uptime:       func() (time.Duration, error) { return time.Hour, nil },
		pause:        func(time.Duration) {},
		logf:         func(slog.Level, string, ...any) { t.Fatal("a look failed") },
	}
	held := func(want string) {
		t.Helper()
		record := box.tick()
		if record.Current != nil || record.Held == nil || record.Held.Code != autoHeldBusy || !strings.Contains(record.Held.Detail, want) {
			t.Fatalf("not held for %q: %+v %+v", want, record.Held, record.Current)
		}
		if box.checks != 0 || len(box.actions) != 0 {
			t.Fatalf("checks %d actions %v", box.checks, box.actions)
		}
	}
	held("an update of immich finished less than 5 minutes ago")

	// 6 minutes after the update: app work that holds the lifecycle lock (shared, as the Control Panel's) holds it.
	box.at("2026-12-11 03:04")
	fd, err := syscall.Open(filepath.Join(lifecycle, "core-lifecycle.flock"), syscall.O_CREAT|syscall.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(fd, syscall.LOCK_SH); err != nil {
		t.Fatal(err)
	}
	held("app or platform work holds the lifecycle lock")
	syscall.Close(fd)

	// Incus still starts a container: every look sees it.
	incus = fmt.Errorf("busy fixture: %w", systemupdateProviderUnsettled(t))
	held("Incus is still working")
	if looks != systemAutoLooks {
		t.Fatalf("Incus was looked at %d times", looks)
	}
	// A short command between looks does not hold it (the job looks again right before it stages: the command has
	// ended by then).
	looks = 0
	box.probes.incusIdle = func(context.Context) error {
		looks++
		if looks >= 2 {
			return nil
		}
		return incus
	}
	box.at("2026-12-11 03:06")
	if record := box.tick(); record.Current == nil || record.Held != nil || len(box.actions) != 1 {
		t.Fatalf("did not start: %+v %v", record, box.actions)
	}
}

// The box's own start holds the night's update for its first 10 minutes (Incus starts the apps, Spine's boot checks
// run).
func TestSystemAutoWaitsAfterTheBoxStarted(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	up := 3 * time.Minute
	box.probes = &systemAutoBusyProbes{
		now: func() time.Time { return box.now }, backupHeld: func() bool { return false }, quiescent: func() error { return nil },
		lastAppWork:  func() (time.Time, string, error) { return time.Time{}, "", nil },
		platformIdle: func() (bool, error) { return true, nil }, incusIdle: func(context.Context) error { return nil },
		uptime: func() (time.Duration, error) { return up, nil }, pause: func(time.Duration) {}, logf: func(slog.Level, string, ...any) {},
	}
	if record := box.tick(); record.Held == nil || record.Held.Detail != "the box started less than 10 minutes ago" {
		t.Fatalf("held %+v", record.Held)
	}
	up = 11 * time.Minute
	if record := box.tick(); record.Current == nil {
		t.Fatalf("did not start: %+v", record)
	}
}

// systemupdateProviderUnsettled is the error Incus's operation look gives while one runs.
func systemupdateProviderUnsettled(t *testing.T) error {
	t.Helper()
	bin := t.TempDir()
	script := "#!/bin/sh\nprintf '%s\\n' '{\"type\":\"sync\",\"status_code\":200,\"error_code\":0,\"error\":\"\",\"metadata\":{\"running\":[{\"id\":\"op1\",\"class\":\"task\",\"status_code\":103}]}}'\n"
	if err := os.WriteFile(filepath.Join(bin, "incus"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	err := systemupdate.CoreProviderSettledNow(context.Background())
	if !systemupdate.IsCoreProviderUnsettled(err) {
		t.Fatalf("not unsettled: %v", err)
	}
	return err
}

func TestSystemAutoDefersARefusedCheckpointToTheNextNight(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	record := box.tick()
	id := record.Current.RequestID
	box.requests[id].Phase, box.requests[id].AdmissionRetryable, box.requests[id].PreparationOnly = "applying", true, false
	box.at("2026-12-11 03:05")
	record = box.tick()
	if len(box.actions) != 2 || box.actions[1] != "cancel "+id || record.DeferredNight != "2026-12-11" || record.Held.Code != autoHeldAdmission {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
	box.at("2026-12-11 03:06")
	record = box.tick()
	if len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultDeferred || len(record.Failed) != 0 {
		t.Fatalf("record %+v", record)
	}
	box.at("2026-12-11 04:00")
	box.tick()
	if len(box.actions) != 2 {
		t.Fatalf("retried the same night: %v", box.actions)
	}
	box.at("2026-12-12 03:00")
	box.tick()
	if len(box.actions) != 3 || !strings.HasPrefix(box.actions[2], "stage ") {
		t.Fatalf("not retried the next night: %v", box.actions)
	}
}

func TestSystemAutoCancelsAStoppedPreparationAndTriesAgainTheNextNight(t *testing.T) {
	// The shape the coordinator writes: an effect error (a member download that did not verify) leaves verify-members
	// started with an unknown result, and the request asks for attention. Nothing past preparation ran.
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	id := box.tick().Current.RequestID
	r := box.requests[id]
	r.Phase, r.Error = "needs-recovery", "Native action outcome is uncertain; resume its retained checks or use verified recovery"
	r.StoppedStep, r.StoppedEvidence = "verify-members", "complete selected members did not verify"
	box.at("2026-12-11 03:01")
	record := box.tick()
	if strings.Join(box.actions, ",") != "stage "+id+",cancel "+id || record.DeferredNight != "2026-12-11" {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
	box.at("2026-12-11 03:02")
	record = box.tick()
	attempt := record.Attempts[0]
	if len(record.Attempts) != 1 || attempt.Result != autoResultFailed || !attempt.Retry || attempt.Step != "verify-members" ||
		attempt.Reason != "complete selected members did not verify" || len(record.Failed) != 0 {
		t.Fatalf("record %+v", record)
	}
	box.at("2026-12-11 04:00")
	box.tick()
	box.at("2026-12-12 03:00")
	box.tick()
	if len(box.actions) != 3 || !strings.HasPrefix(box.actions[2], "stage ") {
		t.Fatalf("not tried again the next night: %v", box.actions)
	}

	// A preparation step recorded failed is the same.
	id = box.record().Current.RequestID
	box.requests[id].FailedStep, box.requests[id].Evidence = "stage-host", "the host part did not stage"
	box.at("2026-12-12 03:01")
	box.tick()
	box.at("2026-12-12 03:02")
	if record = box.tick(); len(record.Attempts) != 2 || !record.Attempts[1].Retry || len(record.Failed) != 0 || record.DeferredNight != "2026-12-12" {
		t.Fatalf("record %+v", record)
	}
}

func TestSystemAutoOwnerCancelIsNotRetried(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", true)
	box.at("2026-12-11 03:00")
	record := box.tick()
	box.requests[record.Current.RequestID].Phase = "awaiting-restart"
	box.settings.System = false
	box.at("2026-12-11 03:10")
	box.tick()
	if len(box.actions) != 1 {
		t.Fatalf("activated with the switch off: %v", box.actions)
	}
	box.finishCurrent("cancelled")
	box.settings.System = true
	box.at("2026-12-12 03:00")
	record = box.tick()
	if len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultCancelled || len(box.actions) != 1 {
		t.Fatalf("record %+v actions %v", record, box.actions)
	}
}

func TestSystemAutoCheckFailureAndLostRecord(t *testing.T) {
	box := newFakeBox(t)
	box.checkErr = fmt.Errorf("release host unreachable")
	box.at("2026-12-11 03:00")
	record := box.tick()
	if record.LastCheck == nil || record.LastCheck.Result != "error" || record.Held.Code != autoHeldCheckFailed {
		t.Fatalf("record %+v", record)
	}
	box.checkErr = nil
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:31")
	record = box.tick()
	delete(box.requests, record.Current.RequestID)
	box.current = ""
	box.at("2026-12-11 03:32")
	if record = box.tick(); record.Current != nil || record.Attempts[0].Result != autoResultUnknown {
		t.Fatalf("record %+v", record)
	}
}

func TestSystemAutoRecordIsReadableAndWrittenOnlyOnChange(t *testing.T) {
	box := newFakeBox(t)
	box.at("2026-12-11 03:00")
	box.tick()
	info, err := os.Stat(box.path)
	if err != nil || info.Mode().Perm() != 0644 {
		t.Fatalf("record %v %v", info, err)
	}
	before, _ := os.ReadFile(box.path)
	box.at("2026-12-11 03:05")
	box.tick()
	after, _ := os.ReadFile(box.path)
	if string(before) != string(after) {
		t.Fatalf("an unchanged record was rewritten:\n%s\n%s", before, after)
	}
	// A record of another schema is started anew.
	if err := os.WriteFile(box.path, []byte(`{"schema":"other"}`), 0644); err != nil {
		t.Fatal(err)
	}
	if record := box.tick(); record.Schema != systemAutoRecordSchema {
		t.Fatalf("record %+v", record)
	}
}

// A System update waits while the Control Panel updates a system container or YouEye AI: that work holds the app
// lifecycle lock shared and leaves no record the barrier reads.
func TestSystemAutoBusyWaitsForLifecycleWork(t *testing.T) {
	root := filepath.Join(t.TempDir(), "app-updates")
	barrier := systemupdate.CoreLifecycleBarrier{Root: root}
	backup := filepath.Join(t.TempDir(), ".operation.flock")
	probes := systemAutoBusyProbes{
		now:          time.Now,
		backupHeld:   func() bool { return backupLockHeld(backup) },
		quiescent:    barrier.Quiescent,
		lastAppWork:  barrier.LastAppUpdateFinished,
		platformIdle: func() (bool, error) { return api.PlatformIdle(barrier, backup) },
		incusIdle:    func(context.Context) error { return nil },
		uptime:       func() (time.Duration, error) { return time.Hour, nil },
		pause:        func(time.Duration) {},
		logf:         func(slog.Level, string, ...any) { t.Fatal("a look failed") },
	}
	if reason, held := probes.busy(); reason != "" || held {
		t.Fatalf("an idle box is busy: %q %v", reason, held)
	}
	file, err := os.OpenFile(filepath.Join(root, "core-lifecycle.flock"), os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_SH); err != nil {
		t.Fatal(err)
	}
	reason, held := probes.busy()
	if held || !strings.Contains(reason, "lifecycle lock") {
		t.Fatalf("a running system container update: %q %v", reason, held)
	}
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	box.busy = reason
	if record := box.tick(); record.Held == nil || record.Held.Code != autoHeldBusy || box.checks != 0 || len(box.actions) != 0 {
		t.Fatalf("held %+v checks %d actions %v", record.Held, box.checks, box.actions)
	}
	file.Close()
	if reason, held := probes.busy(); reason != "" || held {
		t.Fatalf("after the update: %q %v", reason, held)
	}
	box.busy = ""
	box.at("2026-12-11 03:01")
	if box.tick(); box.checks != 1 {
		t.Fatalf("the job did not go on: checks %d", box.checks)
	}
}

// Work that starts after the night's check (the Control Panel's own night updates) holds the job while it runs, and
// Settings stops saying so once it ends, before the next check.
func TestSystemAutoBusyHoldEndsWithTheWork(t *testing.T) {
	box := newFakeBox(t)
	box.offer(box.installed, false)
	box.channel.ManifestSHA256 = box.digest
	box.at("2026-12-11 03:00")
	if record := box.tick(); record.LastCheck == nil || record.LastCheck.Result != "up-to-date" || box.checks != 1 {
		t.Fatalf("check %+v checks %d", record.LastCheck, box.checks)
	}
	box.busy = "app or platform work in the Control Panel holds the app lifecycle lock"
	box.at("2026-12-11 03:05")
	if record := box.tick(); record.Held == nil || record.Held.Code != autoHeldBusy {
		t.Fatalf("held %+v", record.Held)
	}
	box.busy = ""
	box.at("2026-12-11 03:06")
	if record := box.tick(); record.Held != nil || box.checks != 1 || len(box.actions) != 0 {
		t.Fatalf("held %+v checks %d actions %v", record.Held, box.checks, box.actions)
	}
}

// Work the Control Panel starts while the channel is read holds the release back; it starts at the first tick after
// that work ends, not at the next half-hourly check.
func TestSystemAutoStageWaitsForWorkStartedDuringTheCheck(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	box.duringCheck = func() { box.busy = "app or platform work in the Control Panel holds the app lifecycle lock" }
	record := box.tick()
	if record.Held == nil || record.Held.Code != autoHeldBusy || record.Current != nil || len(box.actions) != 0 {
		t.Fatalf("held %+v current %+v actions %v", record.Held, record.Current, box.actions)
	}
	if record.LastCheck == nil || record.LastCheck.Result != "available" {
		t.Fatalf("check %+v", record.LastCheck)
	}
	box.duringCheck = nil
	box.at("2026-12-11 03:01")
	if record = box.tick(); record.Current != nil {
		t.Fatalf("started while the work runs: %+v", record.Current)
	}
	box.busy = ""
	box.at("2026-12-11 03:02")
	if record = box.tick(); record.Current == nil || record.Held != nil || box.checks != 2 {
		t.Fatalf("not started once the work ended: current %+v held %+v checks %d", record.Current, record.Held, box.checks)
	}
}

func TestBackupLockHeld(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".operation.flock")
	if backupLockHeld(path) {
		t.Fatal("a missing lock file is held")
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if backupLockHeld(path) {
		t.Fatal("a free lock is held")
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	if !backupLockHeld(path) {
		t.Fatal("an exclusively held lock is free")
	}
}

func TestSystemAutoAsksAgainWhenACancelFails(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	id := box.tick().Current.RequestID
	box.requests[id].FailedStep, box.requests[id].Evidence = "stage-host", "the host part's sha256 differs"
	box.cancelFails = 2
	for minute := 1; minute <= 4; minute++ {
		box.at(fmt.Sprintf("2026-12-11 03:%02d", minute))
		box.tick()
	}
	record := box.record()
	if strings.Join(box.actions, ",") != "stage "+id+",cancel "+id+",cancel "+id+",cancel "+id || record.Current != nil ||
		len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultFailed || !record.Attempts[0].Retry || len(record.Failed) != 0 {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
}

func TestSystemAutoDefersToTheNightAfterTheOneItStartedIn(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 04:50")
	id := box.tick().Current.RequestID
	// The admission ends after the window: the release waits for the next window, not the one after it.
	box.requests[id].Phase, box.requests[id].AdmissionRetryable, box.requests[id].PreparationOnly = "applying", true, false
	box.at("2026-12-11 05:20")
	if record := box.tick(); record.DeferredNight != "2026-12-11" {
		t.Fatalf("deferred %q", record.DeferredNight)
	}
	box.at("2026-12-11 05:21")
	if record := box.tick(); len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultDeferred || record.Attempts[0].Night != "2026-12-11" {
		t.Fatalf("record %+v", record)
	}
	box.at("2026-12-12 03:00")
	box.tick()
	if len(box.actions) != 3 || !strings.HasPrefix(box.actions[2], "stage ") {
		t.Fatalf("not tried the next night: %v", box.actions)
	}
}

func TestSystemAutoRetriesACheckpointRefusedForSpaceTheNextNight(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.at("2026-12-11 03:00")
	id := box.tick().Current.RequestID
	// Spine ends the request itself when the checkpoint's preflight refuses.
	r := box.requests[id]
	r.Phase, r.Complete, r.FailedStep, r.Evidence, r.Error = "cancelled", true, "checkpoint", "not enough free space for the recovery point", "System update stopped"
	box.at("2026-12-11 03:01")
	record := box.tick()
	if len(record.Attempts) != 1 || record.Attempts[0].Result != autoResultFailed || record.Attempts[0].Reason != r.Evidence ||
		!record.Attempts[0].Retry || record.Attempts[0].Step != "checkpoint" || len(record.Failed) != 0 || record.DeferredNight != "2026-12-11" {
		t.Fatalf("record %+v", record)
	}
	box.at("2026-12-11 04:00")
	box.tick()
	box.at("2026-12-12 03:00")
	box.tick()
	if len(box.actions) != 2 || !strings.HasPrefix(box.actions[1], "stage ") {
		t.Fatalf("actions %v", box.actions)
	}
}

func TestSystemAutoDoesNotRetryAReleaseThatRolledBackForTheOwner(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", false)
	box.requests["update-owner"] = &systemAutoRequest{RequestID: "update-owner", ManifestSHA256: digest("0.6.21"), Phase: "rolled-back", Complete: true, TargetVersion: "0.6.21"}
	box.current = "update-owner"
	box.at("2026-12-11 03:00")
	record := box.tick()
	if len(box.actions) != 0 || len(record.Failed) != 1 || record.Failed[0].Version != "0.6.21" || record.Held.Code != autoHeldFailedBefore {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
	box.offer("0.6.22", false)
	box.at("2026-12-11 03:40")
	box.tick()
	if len(box.actions) != 1 || len(box.record().Failed) != 1 {
		t.Fatalf("a newer release was not tried: %v %+v", box.actions, box.record())
	}
}

func TestSystemAutoFollowsItsOwnRequestWhenTheRecordWasLost(t *testing.T) {
	box := newFakeBox(t)
	box.offer("0.6.21", true)
	box.requests["auto-lost"] = &systemAutoRequest{RequestID: "auto-lost", ManifestSHA256: digest("0.6.21"), Phase: "awaiting-restart",
		FromVersion: "0.6.20", TargetVersion: "0.6.21", RestartRequired: true}
	box.current = "auto-lost"
	box.at("2026-12-11 03:00")
	record := box.tick()
	if record.Current == nil || record.Current.RequestID != "auto-lost" || record.Current.TargetVersion != "0.6.21" || len(box.actions) != 0 {
		t.Fatalf("actions %v record %+v", box.actions, record)
	}
	box.at("2026-12-11 03:01")
	box.tick()
	if strings.Join(box.actions, ",") != "activate auto-lost" {
		t.Fatalf("actions %v", box.actions)
	}
}

func TestSystemAutoViewOfAPreparationLeftStarted(t *testing.T) {
	m := systemupdate.CoreManager{Root: t.TempDir()}
	j := systemupdate.CoreJournal{RequestID: "auto-x", Phase: "needs-recovery", Error: "Native action outcome is uncertain",
		Steps: []systemupdate.CoreStep{{Name: "verify-members", State: "started"}, {Name: "checkpoint", State: "pending"}, {Name: "apply-cp", State: "pending"}}}
	view := systemAutoView(m, j)
	if !view.PreparationOnly || view.FailedStep != "" || view.StoppedStep != "verify-members" || view.Complete || view.AdmissionRetryable {
		t.Fatalf("%+v", view)
	}
	// Past preparation it is the owner's decision: the job does not cancel it.
	j.Steps[1].State = "started"
	if view = systemAutoView(m, j); view.PreparationOnly {
		t.Fatalf("%+v", view)
	}
}

func TestSystemAutoLeavesAReleaseThatNeedsAReinstall(t *testing.T) {
	box := newFakeBox(t)
	box.channel = api.CoreUpdateCandidate{Release: releasecache.CoreRelease{Version: "0.8.0"}, ReinstallRequired: true, Message: "reinstall"}
	box.at("2026-12-11 03:01")
	record := box.tick()
	if record.Current != nil || record.Held != nil || len(box.actions) != 0 || record.LastCheck == nil ||
		record.LastCheck.Result != "reinstall" || record.LastCheck.Version != "0.8.0" || record.LastCheck.Message != "reinstall" {
		t.Fatalf("record %+v check %+v actions %v", record, record.LastCheck, box.actions)
	}
}
