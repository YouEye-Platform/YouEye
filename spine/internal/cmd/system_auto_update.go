package cmd

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"gopkg.in/yaml.v3"
)

// The nightly System job: inside the box's update window (youeye.yaml `updates.window`, box time), with automatic
// System updates on, it installs what the box's channel offers through the same Check and Submit as the owner's
// buttons (coreAPIOperations): stage, and for a release with a host part, activate once the coordinator waits at
// awaiting-restart. It records every attempt in systemAutoRecordPath for the Control Panel's history and notices.
//
// It never starts while a request it did not start is unfinished, while app or platform work is unsettled (the
// System lifecycle barrier's own check) or a backup or restore runs. A target that failed, rolled back or was
// cancelled by the owner is not tried again by the job, nor one that rolled back when the owner installed it; a
// newer release is. A request that stopped before the checkpoint (an admission that ended before launch, a download
// or staging that failed) is cancelled, and one whose checkpoint was refused for lack of space is ended by Spine:
// nothing changed, and the release is tried again the next night.

const (
	systemAutoRecordPath   = "/var/lib/youeye/state/updates/system-auto.json"
	systemAutoRecordSchema = "youeye.system-auto.v1"
	systemAutoTick         = time.Minute
	systemAutoFirstTick    = 2 * time.Minute
	// An image part restarts the box: it is activated only with this much of the window left.
	systemAutoActivateMargin = 30 * time.Minute
	// How often the job asks the channel inside the window when nothing was found.
	systemAutoCheckEvery = 30 * time.Minute
	systemAutoKeep       = 30
	systemAutoBackupLock = "/var/lib/youeye/backups/.operation.flock"
	systemAutoRequestTag = "auto-"
)

// Results of an attempt.
const (
	autoResultInstalled  = "installed"
	autoResultRolledBack = "rolled-back"
	autoResultFailed     = "failed"
	autoResultCancelled  = "cancelled"
	autoResultDeferred   = "deferred"
	autoResultUnknown    = "unknown"
)

// Why a night did nothing (systemAutoHeld.Code); the Control Panel words them.
const (
	autoHeldOwnerRequest   = "owner-request"
	autoHeldAwaitRestart   = "owner-request-awaiting-restart"
	autoHeldBusy           = "busy"
	autoHeldBackup         = "backup"
	autoHeldSetup          = "setup"
	autoHeldFailedBefore   = "failed-before"
	autoHeldWindowShort    = "window-short"
	autoHeldCheckFailed    = "check-failed"
	autoHeldStartFailed    = "start-failed"
	autoHeldAdmission      = "admission"
	autoHeldWaitingRestart = "waiting-restart"
)

type systemAutoRecord struct {
	Schema    string `json:"schema"`
	UpdatedAt string `json:"updated_at"`
	// Current is the job's own request while it is unfinished.
	Current *systemAutoAttempt `json:"current,omitempty"`
	// Attempts are the finished ones, oldest first (the last systemAutoKeep).
	Attempts []systemAutoAttempt `json:"attempts"`
	// Failed are targets the job will not try again by itself.
	Failed    []systemAutoTarget `json:"failed,omitempty"`
	LastCheck *systemAutoCheck   `json:"last_check,omitempty"`
	// Held is why the latest window did not install anything (cleared when an attempt starts).
	Held *systemAutoHeld `json:"held,omitempty"`
	// DeferredNight is the window (its box-time start date) the job gave up on: it waits for the next one.
	DeferredNight string `json:"deferred_night,omitempty"`
}

type systemAutoAttempt struct {
	RequestID       string `json:"request_id"`
	ManifestSHA256  string `json:"manifest_sha256"`
	FromVersion     string `json:"from_version"`
	TargetVersion   string `json:"target_version"`
	RestartRequired bool   `json:"restart_required"`
	// Night is the window the attempt started in (its box-time start date).
	Night       string `json:"night,omitempty"`
	StartedAt   string `json:"started_at"`
	ActivatedAt string `json:"activated_at,omitempty"`
	FinishedAt  string `json:"finished_at,omitempty"`
	// Phase is the last phase seen; Step the step that stopped it.
	Phase  string `json:"phase"`
	Step   string `json:"step,omitempty"`
	Result string `json:"result,omitempty"`
	Reason string `json:"reason,omitempty"`
	// cancelling: the job itself asked Spine to cancel, and why (a result).
	Cancelling string `json:"cancelling,omitempty"`
	// Retry: nothing changed and the release is tried again in the next window (a deferred or failed attempt that
	// stopped before the checkpoint, or a checkpoint refused for space).
	Retry bool `json:"retry,omitempty"`
}

type systemAutoTarget struct {
	ManifestSHA256 string `json:"manifest_sha256"`
	Version        string `json:"version"`
	Result         string `json:"result"`
	At             string `json:"at"`
}

type systemAutoCheck struct {
	At      string `json:"at"`
	Result  string `json:"result"` // up-to-date, available, reinstall, error
	Version string `json:"version,omitempty"`
	Message string `json:"message,omitempty"`
}

type systemAutoHeld struct {
	Night  string `json:"night"`
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
	At     string `json:"at"`
}

// systemAutoRequest is what the job needs to know of one System request.
type systemAutoRequest struct {
	RequestID           string
	ManifestSHA256      string
	Phase               string
	FromVersion         string
	TargetVersion       string
	Complete            bool
	ActivationRequested bool
	RestartRequired     bool
	// AdmissionRetryable: the admission of the checkpoint or of the member check ended with nothing launched (Spine
	// cancels the request on that proof).
	AdmissionRetryable bool
	// FailedStep is a step that failed; PreparationOnly says nothing past preparation ran (Cancel is the way on).
	FailedStep      string
	Evidence        string
	PreparationOnly bool
	Error           string
	// StoppedStep is the step that stopped it (failed, or started when recovery took over) and StoppedEvidence why,
	// as the status API says it.
	StoppedStep     string
	StoppedEvidence string
}

type systemAutoCore struct {
	InstalledVersion string
	InstalledDigest  string
	// Current is the request in journal.json (nil: none).
	Current *systemAutoRequest
}

type systemAutoDeps struct {
	now       func() time.Time
	settings  func() (autoupdate.Settings, *time.Location)
	setupDone func() bool
	core      func() (systemAutoCore, error)
	request   func(requestID string) (systemAutoRequest, error)
	// busy names app or platform work that would refuse or hold a System update now ("" when none), and backup
	// whether a backup or restore holds its lock.
	busy   func() (reason string, backup bool)
	check  func(context.Context) (api.CoreUpdateCandidate, error)
	submit func(context.Context, string, api.CoreUpdateRequest) error
	newID  func() string
	path   string
	logf   func(level slog.Level, format string, args ...any)
}

type systemAutoJob struct{ deps systemAutoDeps }

func (j systemAutoJob) load() systemAutoRecord {
	record := systemAutoRecord{Schema: systemAutoRecordSchema}
	raw, err := os.ReadFile(j.deps.path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			j.deps.logf(slog.LevelWarn, "the automatic System update record can't be read: %v", err)
		}
		return record
	}
	if err := json.Unmarshal(raw, &record); err != nil || record.Schema != systemAutoRecordSchema {
		j.deps.logf(slog.LevelWarn, "the automatic System update record is not one this Spine reads; starting a new one")
		return systemAutoRecord{Schema: systemAutoRecordSchema}
	}
	return record
}

func (j systemAutoJob) save(before string, record systemAutoRecord) {
	record.Schema = systemAutoRecordSchema
	probe := record
	probe.UpdatedAt = ""
	encoded, _ := json.Marshal(probe)
	if string(encoded) == before {
		return
	}
	record.UpdatedAt = j.deps.now().UTC().Format(time.RFC3339)
	raw, err := json.MarshalIndent(record, "", "  ")
	if err == nil {
		err = writeFileAtomic(j.deps.path, append(raw, '\n'), 0644)
	}
	if err != nil {
		j.deps.logf(slog.LevelWarn, "the automatic System update record can't be written: %v", err)
	}
}

func fingerprint(record systemAutoRecord) string {
	record.UpdatedAt = ""
	encoded, _ := json.Marshal(record)
	return string(encoded)
}

// tick is one look, once a minute.
func (j systemAutoJob) tick(ctx context.Context) {
	record := j.load()
	before := fingerprint(record)
	defer func() { j.save(before, record) }()

	now := j.deps.now()
	stamp := now.UTC().Format(time.RFC3339)
	settings, location := j.deps.settings()
	start, end, inside := settings.Window.At(now, location)
	night := autoupdate.Night(start)
	hold := func(code, detail string) {
		if record.Held != nil && record.Held.Night == night && record.Held.Code == code && record.Held.Detail == detail {
			return
		}
		record.Held = &systemAutoHeld{Night: night, Code: code, Detail: detail, At: stamp}
		j.deps.logf(slog.LevelInfo, "automatic System update held tonight (%s): %s %s", night, code, detail)
	}

	// The job's own request comes first: it is followed to its end whatever the settings say now.
	if record.Current != nil {
		if !j.follow(ctx, &record, now, stamp, settings, inside, end, night, hold) {
			return
		}
	}
	if !settings.System || !inside || record.DeferredNight == night {
		return
	}
	if !j.deps.setupDone() {
		hold(autoHeldSetup, "")
		return
	}
	core, err := j.deps.core()
	if err != nil {
		hold(autoHeldBusy, err.Error())
		return
	}
	if current := core.Current; current != nil && current.Complete && current.Phase == "rolled-back" && !strings.HasPrefix(current.RequestID, systemAutoRequestTag) &&
		!rolledBackForNoAddress(*current) {
		// The owner's own install of it rolled back: the job does not try that release again.
		j.notAgain(&record, current.ManifestSHA256, current.TargetVersion, autoResultRolledBack, stamp)
	}
	if current := core.Current; current != nil && !current.Complete && strings.HasPrefix(current.RequestID, systemAutoRequestTag) {
		// The job's own request, whose record was lost: follow it again from the next tick.
		record.Current = &systemAutoAttempt{RequestID: current.RequestID, ManifestSHA256: current.ManifestSHA256, FromVersion: current.FromVersion,
			TargetVersion: current.TargetVersion, RestartRequired: current.RestartRequired, Night: night, StartedAt: stamp, Phase: current.Phase}
		j.deps.logf(slog.LevelWarn, "automatic System update %s was not in the record; following it again", current.RequestID)
		return
	}
	if core.Current != nil && !core.Current.Complete {
		if core.Current.Phase == "awaiting-restart" {
			hold(autoHeldAwaitRestart, core.Current.TargetVersion)
		} else {
			hold(autoHeldOwnerRequest, core.Current.TargetVersion)
		}
		return
	}
	if reason, backup := j.deps.busy(); backup {
		hold(autoHeldBackup, "")
		return
	} else if reason != "" {
		hold(autoHeldBusy, reason)
		return
	}
	// The work it waited for has ended: Settings no longer says it waits (the next check may not come tonight).
	waited := record.Held != nil && (record.Held.Code == autoHeldBusy || record.Held.Code == autoHeldBackup)
	if waited {
		record.Held = nil
	}
	// A release found while other work held the job starts as soon as that work ends, not at the next check.
	if record.LastCheck != nil && !(waited && record.LastCheck.Result == "available") {
		if at, err := time.Parse(time.RFC3339, record.LastCheck.At); err == nil && now.Sub(at) < systemAutoCheckEvery && now.Sub(at) >= 0 {
			return
		}
	}
	candidate, err := j.deps.check(ctx)
	if err != nil {
		record.LastCheck = &systemAutoCheck{At: stamp, Result: "error", Message: err.Error()}
		hold(autoHeldCheckFailed, err.Error())
		return
	}
	if candidate.ReinstallRequired {
		// The channel's release is installed from its installer: nothing to stage, and nothing held (the owner acts).
		record.LastCheck = &systemAutoCheck{At: stamp, Result: "reinstall", Version: candidate.Release.Version, Message: candidate.Message}
		record.Held = nil
		return
	}
	if candidate.Behind || candidate.ManifestSHA256 == "" || candidate.ManifestSHA256 == core.InstalledDigest {
		record.LastCheck = &systemAutoCheck{At: stamp, Result: "up-to-date", Version: core.InstalledVersion, Message: candidate.Message}
		// Nothing is held back once the box runs what the channel offers (installed by hand, say).
		record.Held = nil
		return
	}
	record.LastCheck = &systemAutoCheck{At: stamp, Result: "available", Version: candidate.Release.Version}
	for _, failed := range record.Failed {
		if failed.ManifestSHA256 == candidate.ManifestSHA256 {
			hold(autoHeldFailedBefore, candidate.Release.Version)
			return
		}
	}
	// A release that restarts the box starts only when it can finish tonight; else it waits for the next window.
	if candidate.RestartRequired && end.Sub(now) < systemAutoActivateMargin {
		hold(autoHeldWindowShort, candidate.Release.Version)
		return
	}
	// Asked again: the check takes a while, and the Control Panel's night job may have started an update meanwhile
	// (it goes on until it sees this check's "available").
	if reason, backup := j.deps.busy(); backup {
		hold(autoHeldBackup, "")
		return
	} else if reason != "" {
		hold(autoHeldBusy, reason)
		return
	}
	request := api.CoreUpdateRequest{RequestID: systemAutoRequestTag + j.deps.newID(), CommandID: j.deps.newID(), ManifestSHA256: candidate.ManifestSHA256}
	if err := j.deps.submit(ctx, "stage", request); err != nil {
		hold(autoHeldStartFailed, err.Error())
		return
	}
	record.Held = nil
	record.Current = &systemAutoAttempt{RequestID: request.RequestID, ManifestSHA256: request.ManifestSHA256, FromVersion: core.InstalledVersion,
		TargetVersion: candidate.Release.Version, RestartRequired: candidate.RestartRequired, Night: night, StartedAt: stamp, Phase: "prepared"}
	j.deps.logf(slog.LevelInfo, "automatic System update to %s started (request %s)", candidate.Release.Version, request.RequestID)
}

// follow advances the job's own request. It reports whether the job may go on to look for another release in this
// tick (its request has ended).
func (j systemAutoJob) follow(ctx context.Context, record *systemAutoRecord, now time.Time, stamp string, settings autoupdate.Settings,
	inside bool, end time.Time, night string, hold func(code, detail string)) bool {
	current := record.Current
	request, err := j.deps.request(current.RequestID)
	if errors.Is(err, os.ErrNotExist) {
		j.finish(record, stamp, autoResultUnknown, "the update's record is gone", false)
		return false
	}
	if err != nil {
		j.deps.logf(slog.LevelWarn, "automatic System update %s can't be read: %v", current.RequestID, err)
		return false
	}
	current.Phase = request.Phase
	if step := firstNonEmpty(request.FailedStep, request.StoppedStep); step != "" {
		current.Step = step
	}
	// The night the attempt started in: a release deferred tonight waits for the next window, also when tonight's
	// window has ended by the time the request does.
	attemptNight := firstNonEmpty(current.Night, night)
	if request.Complete {
		switch {
		case request.Phase == "committed":
			j.finish(record, stamp, autoResultInstalled, "", false)
			// A stepping stone may lead on: look again at once.
			record.LastCheck = nil
			return true
		case request.Phase == "rolled-back" && rolledBackForNoAddress(request):
			// The box had no network address after the restart (a router that answered DHCP too late): the release
			// itself is not at fault, so it is tried again the next night.
			// After systemAutoNoAddressNights such nights in a row the release itself may be what loses the address:
			// it is not tried again by itself.
			record.DeferredNight = attemptNight
			minutes, _ := systemupdate.NoHostAddressMinutes(request.StoppedEvidence)
			reason := systemupdate.NoHostAddressError{Minutes: minutes}.Error()
			if noAddressNights(*record, current.ManifestSHA256)+1 >= systemAutoNoAddressNights {
				j.finish(record, stamp, autoResultRolledBack, fmt.Sprintf("%s, %d nights in a row; it is not tried again by itself", reason, systemAutoNoAddressNights), true)
			} else {
				j.finish(record, stamp, autoResultRolledBack, reason+"; it will try again", false)
			}
		case request.Phase == "rolled-back":
			j.finish(record, stamp, autoResultRolledBack, firstNonEmpty(request.StoppedEvidence, request.Evidence, request.Error), true)
		case current.Cancelling == autoResultDeferred:
			j.finish(record, stamp, autoResultDeferred, "other work kept the System from starting the update", false)
		case current.Cancelling == autoResultFailed:
			// A preparation step stopped (a download that did not verify, staging that failed): nothing changed, so a
			// passing fault does not shut the release out. Tried again the next night.
			record.DeferredNight = attemptNight
			j.finish(record, stamp, autoResultFailed, firstNonEmpty(current.Reason, request.Evidence, request.Error), false)
		case request.FailedStep == "checkpoint":
			// Spine ended it itself: the checkpoint's preflight refused (not enough space for the recovery point), and
			// nothing changed. Said in the history, and tried again the next night, when the space may be there.
			record.DeferredNight = attemptNight
			j.finish(record, stamp, autoResultFailed, firstNonEmpty(request.Evidence, request.Error), false)
		case request.FailedStep != "" || request.Error != "":
			j.finish(record, stamp, autoResultFailed, firstNonEmpty(request.Evidence, request.Error), true)
		default:
			j.finish(record, stamp, autoResultCancelled, "cancelled in Settings", true)
		}
		return false
	}
	// Stopped in preparation: a step failed, or an effect error left verify-members or stage-host started with an
	// unknown result and Spine asks for attention (needs-recovery). Either way nothing past preparation ran.
	preparationStopped := request.PreparationOnly && (request.FailedStep != "" || request.Phase == "needs-recovery")
	cancellable := request.AdmissionRetryable || preparationStopped || request.Phase == "cancelling"
	if current.Cancelling != "" && !cancellable {
		// Retried and past the point a cancel could end it (the owner pressed Retry): it is followed as it goes.
		current.Cancelling = ""
	}
	switch {
	case cancellable && (current.Cancelling != "" || request.Phase != "cancelling"):
		if current.Cancelling == "" {
			if request.AdmissionRetryable {
				// Nothing was launched: cancel it and try the next night (a request left here would hold the owner's
				// buttons).
				current.Cancelling = autoResultDeferred
				record.DeferredNight = attemptNight
				hold(autoHeldAdmission, current.TargetVersion)
			} else {
				current.Cancelling = autoResultFailed
				current.Reason = firstNonEmpty(request.Evidence, request.StoppedEvidence)
				record.DeferredNight = attemptNight
			}
		}
		// Asked again on every tick until Spine has ended it: a cancel that failed would leave the request holding the
		// owner's buttons.
		j.cancel(ctx, current)
	case request.Phase == "awaiting-restart" && !request.ActivationRequested:
		if !settings.System {
			return false // turned off since: the staged release waits for the owner's Restart and install
		}
		if !inside || end.Sub(now) < systemAutoActivateMargin {
			hold(autoHeldWaitingRestart, current.TargetVersion)
			return false
		}
		if reason, backup := j.deps.busy(); backup {
			hold(autoHeldBackup, "")
			return false
		} else if reason != "" {
			hold(autoHeldBusy, reason)
			return false
		}
		command := api.CoreUpdateRequest{RequestID: current.RequestID, CommandID: j.deps.newID(), ManifestSHA256: current.ManifestSHA256}
		if err := j.deps.submit(ctx, "activate", command); err != nil {
			hold(autoHeldStartFailed, err.Error())
			return false
		}
		current.ActivatedAt = stamp
		record.Held = nil
		j.deps.logf(slog.LevelInfo, "automatic System update to %s: restarting into the new release (request %s)", current.TargetVersion, current.RequestID)
	}
	return false
}

func (j systemAutoJob) cancel(ctx context.Context, current *systemAutoAttempt) {
	command := api.CoreUpdateRequest{RequestID: current.RequestID, CommandID: j.deps.newID(), ManifestSHA256: current.ManifestSHA256}
	if err := j.deps.submit(ctx, "cancel", command); err != nil {
		j.deps.logf(slog.LevelWarn, "automatic System update %s could not be cancelled: %v", current.RequestID, err)
	}
}

// finish ends the job's own attempt; notAgain adds its release to those the job does not try again.
func (j systemAutoJob) finish(record *systemAutoRecord, stamp, result, reason string, notAgain bool) {
	attempt := *record.Current
	attempt.Result, attempt.FinishedAt, attempt.Cancelling = result, stamp, ""
	attempt.Retry = !notAgain && (result == autoResultFailed || result == autoResultDeferred)
	if reason != "" {
		attempt.Reason = reason
	}
	record.Current = nil
	record.Attempts = append(record.Attempts, attempt)
	if len(record.Attempts) > systemAutoKeep {
		record.Attempts = record.Attempts[len(record.Attempts)-systemAutoKeep:]
	}
	if notAgain {
		j.notAgain(record, attempt.ManifestSHA256, attempt.TargetVersion, result, stamp)
	}
	level := slog.LevelInfo
	if result != autoResultInstalled && result != autoResultDeferred {
		level = slog.LevelWarn
	}
	j.deps.logf(level, "automatic System update to %s: %s %s", attempt.TargetVersion, result, reason)
}

// notAgain adds a release to those the job does not try again (once).
func (j systemAutoJob) notAgain(record *systemAutoRecord, manifest, version, result, stamp string) {
	if manifest == "" {
		return
	}
	for _, failed := range record.Failed {
		if failed.ManifestSHA256 == manifest {
			return
		}
	}
	record.Failed = append(record.Failed, systemAutoTarget{ManifestSHA256: manifest, Version: version, Result: result, At: stamp})
	if len(record.Failed) > systemAutoKeep {
		record.Failed = record.Failed[len(record.Failed)-systemAutoKeep:]
	}
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Chmod(mode); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}

// ── The live dependencies ────────────────────────────────────────────────────────────────────────────────────

// startSystemAutoUpdates starts the nightly System job on an installed appliance (nothing elsewhere).
func startSystemAutoUpdates() {
	if _, err := installedCoreRuntime(); err != nil {
		return
	}
	job := systemAutoJob{deps: liveSystemAutoDeps()}
	go func() {
		time.Sleep(systemAutoFirstTick)
		for {
			func() {
				defer func() {
					if r := recover(); r != nil {
						job.deps.logf(slog.LevelError, "automatic System update job: %v", r)
					}
				}()
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
				defer cancel()
				job.tick(ctx)
			}()
			time.Sleep(systemAutoTick)
		}
	}()
}

func liveSystemAutoDeps() systemAutoDeps {
	var warned string
	logf := func(level slog.Level, format string, args ...any) {
		logging.LineAt(level, "system-auto-update", "", format, args...)
	}
	return systemAutoDeps{
		now: time.Now,
		settings: func() (autoupdate.Settings, *time.Location) {
			settings, warnings, err := autoupdate.Read(autoupdate.ConfigPath)
			if err != nil {
				warnings = append(warnings, "youeye.yaml can't be read: "+err.Error())
				settings = autoupdate.Settings{System: true, Apps: true, Window: autoupdate.DefaultWindow}
			}
			location, err := autoupdate.Location(settings.Zone)
			if err != nil {
				warnings = append(warnings, err.Error()+": the update window is in UTC")
				location = time.UTC
			}
			// Said once per different problem, not every minute.
			if joined := strings.Join(warnings, "; "); joined != warned {
				warned = joined
				if joined != "" {
					logf(slog.LevelWarn, "%s", joined)
				}
			}
			return settings, location
		},
		setupDone: func() bool {
			raw, err := os.ReadFile(autoupdate.ConfigPath)
			if err != nil {
				return false
			}
			var cfg struct {
				SetupCompleted bool `yaml:"setup_completed"`
			}
			return yaml.Unmarshal(raw, &cfg) == nil && cfg.SetupCompleted
		},
		core: func() (systemAutoCore, error) {
			m := systemupdate.CoreManager{Root: systemupdate.CoreStatePath}
			var out systemAutoCore
			receipt, err := m.ReadReceipt()
			if err != nil {
				return out, err
			}
			out.InstalledVersion, out.InstalledDigest = receipt.Release.Version, receipt.ManifestSHA256
			j, err := m.Read()
			if errors.Is(err, os.ErrNotExist) {
				return out, nil
			}
			if err != nil {
				return out, err
			}
			view := systemAutoView(m, j)
			out.Current = &view
			return out, nil
		},
		request: func(requestID string) (systemAutoRequest, error) {
			m := systemupdate.CoreManager{Root: systemupdate.CoreStatePath}
			j, err := m.ReadRequest(requestID)
			if err != nil {
				return systemAutoRequest{}, err
			}
			return systemAutoView(m, j), nil
		},
		busy:  liveSystemAutoBusy(logf).busy,
		check: coreAPIOperations{}.Check,
		submit: func(ctx context.Context, action string, request api.CoreUpdateRequest) error {
			_, err := coreAPIOperations{}.Submit(ctx, action, request)
			// The pruning of finished updates yields to a waiting action: the next tick tries again.
			return err
		},
		newID: func() string {
			buffer := make([]byte, 12)
			_, _ = rand.Read(buffer)
			return hex.EncodeToString(buffer)
		},
		path: systemAutoRecordPath,
		logf: logf,
	}
}

// systemAutoNoAddressNights is how many nights in a row a release is undone for no network address before the job
// stops trying it by itself.
const systemAutoNoAddressNights = 3

// noAddressNights counts the job's latest finished attempts of manifest that were undone for no network address, in
// a row (another release or another outcome ends the run).
func noAddressNights(record systemAutoRecord, manifest string) int {
	count := 0
	for i := len(record.Attempts) - 1; i >= 0; i-- {
		a := record.Attempts[i]
		if a.ManifestSHA256 != manifest || a.Result != autoResultRolledBack {
			break
		}
		if _, ok := systemupdate.NoHostAddressMinutes(a.Reason); !ok {
			break
		}
		count++
	}
	return count
}

// rolledBackForNoAddress: the update was undone because the box had no network address after its restart.
func rolledBackForNoAddress(request systemAutoRequest) bool {
	_, ok := systemupdate.NoHostAddressMinutes(request.StoppedEvidence)
	return ok
}

// systemAutoView reads what the job needs from a journal, as the status API reports it to the Control Panel.
func systemAutoView(m systemupdate.CoreManager, j systemupdate.CoreJournal) systemAutoRequest {
	view := systemAutoRequest{RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256, Phase: j.Phase, FromVersion: j.Previous.Release.Version,
		TargetVersion: j.Target.Version, Complete: m.TransactionComplete(j), ActivationRequested: j.ActivationRequested,
		RestartRequired: j.RestartRequired, Error: j.Error, PreparationOnly: true}
	executor := systemupdate.NativeCoreExecutor{Root: m.Root}
	for _, step := range j.Steps {
		if step.State != "pending" && step.Name != "verify-members" && step.Name != "stage-host" {
			view.PreparationOnly = false
		}
		if step.State == "failed" && view.FailedStep == "" {
			view.FailedStep, view.Evidence = step.Name, api.CoreStepEvidence(step.Evidence)
		}
		if (step.Name == "checkpoint" || step.Name == "verify-members") && step.State == "started" {
			if observed, err := executor.ActionStatus(j, step); err == nil && observed.State == "retryable" && observed.Stage == "admission" && observed.EffectState == "not-started" {
				view.AdmissionRetryable = true
			}
		}
	}
	if len(j.RecoverySteps) > 0 {
		view.PreparationOnly = false
	}
	view.StoppedStep, view.StoppedEvidence = api.CoreStoppedStep(m.Root, j)
	return view
}

// systemAutoBusyProbes are the looks of the job's busy check. The job starts a System update only on a box at
// rest: a System update stops every writer, and a stop that meets an app's containers while they still start (an
// app update that just committed, the box's own boot) failed and left the box closed.
type systemAutoBusyProbes struct {
	now          func() time.Time
	backupHeld   func() bool
	quiescent    func() error
	lastAppWork  func() (time.Time, string, error)
	platformIdle func() (bool, error)
	incusIdle    func(context.Context) error // nil when no Incus operation runs, systemupdate.IsCoreProviderUnsettled when one does
	uptime       func() (time.Duration, error)
	pause        func(time.Duration)
	logf         func(level slog.Level, format string, args ...any)
}

const (
	// systemAutoAppSettle: how long after an app update finished the job waits (its containers start after it).
	systemAutoAppSettle = 5 * time.Minute
	// systemAutoBootSettle: how long after the box started the job waits (Incus starts every app, Spine's boot checks).
	systemAutoBootSettle = 10 * time.Minute
	// systemAutoLooks: the lock and Incus looks are taken this many times, a second apart; one clear look is enough.
	// The Control Panel's prober passes the admission gate for a moment every 30 s per app, and its health checks
	// run short Incus commands: work that lasts is seen in every look.
	systemAutoLooks = 5
)

func liveSystemAutoBusy(logf func(level slog.Level, format string, args ...any)) systemAutoBusyProbes {
	barrier := systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}
	return systemAutoBusyProbes{
		now:          time.Now,
		backupHeld:   func() bool { return backupLockHeld(systemAutoBackupLock) },
		quiescent:    barrier.Quiescent,
		lastAppWork:  barrier.LastAppUpdateFinished,
		platformIdle: func() (bool, error) { return api.PlatformIdle(barrier, systemAutoBackupLock) },
		incusIdle:    systemupdate.CoreProviderSettledNow,
		uptime: func() (time.Duration, error) {
			raw, err := os.ReadFile("/proc/uptime")
			if err != nil {
				return 0, err
			}
			fields := strings.Fields(string(raw))
			if len(fields) == 0 {
				return 0, errors.New("/proc/uptime is empty")
			}
			seconds, err := strconv.ParseFloat(fields[0], 64)
			return time.Duration(seconds * float64(time.Second)), err
		},
		pause: time.Sleep,
		logf:  logf,
	}
}

// busy names the work that keeps the job from starting a System update now ("" when none), and backup says that a
// backup or restore runs. A look that could not be taken (a file, a lock or Incus that can't be read) is logged and
// holds nothing: the checkpoint's own admission still refuses unsettled work.
func (p systemAutoBusyProbes) busy() (string, bool) {
	if p.backupHeld() {
		return "", true
	}
	if err := p.quiescent(); err != nil {
		return err.Error(), false
	}
	now := p.now()
	if up, err := p.uptime(); err == nil && up < systemAutoBootSettle {
		return fmt.Sprintf("the box started less than %d minutes ago", int(systemAutoBootSettle/time.Minute)), false
	}
	if at, app, err := p.lastAppWork(); err != nil {
		p.logf(slog.LevelWarn, "the app update records can't be read: %v", err)
	} else if since := now.Sub(at); !at.IsZero() && since < systemAutoAppSettle && since > -time.Minute {
		return fmt.Sprintf("an update of %s finished less than %d minutes ago", app, int(systemAutoAppSettle/time.Minute)), false
	}
	idle, err := false, error(nil)
	for look := 0; look < systemAutoLooks && !idle; look++ {
		if look > 0 {
			p.pause(time.Second)
		}
		if idle, err = p.platformIdle(); err != nil {
			p.logf(slog.LevelWarn, "the platform locks can't be read: %v", err)
			idle = true
		}
	}
	if !idle {
		return "app or platform work holds the lifecycle lock (an install, update, removal, backup or setup)", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for look := 0; look < systemAutoLooks; look++ {
		if look > 0 {
			p.pause(time.Second)
		}
		err = p.incusIdle(ctx)
		if err == nil {
			return "", false
		}
		if !systemupdate.IsCoreProviderUnsettled(err) {
			p.logf(slog.LevelWarn, "Incus's operations can't be read: %v", err)
			return "", false
		}
	}
	return "Incus is still working (" + err.Error() + ")", false
}

// backupLockHeld reports that a platform backup or restore holds the Control Panel's backup operation lock. It looks
// with a shared, non-waiting lock and lets go at once; a missing lock file means none ever ran.
func backupLockHeld(path string) bool {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); err != nil {
		return errors.Is(err, syscall.EWOULDBLOCK)
	}
	_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	return false
}
