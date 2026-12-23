package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// A Control Panel restart (after setup, a restore, a URL change or new YouEye ID clients) stops the Node process,
// and Next.js then waits for every open request before it exits: an app install started a moment earlier kept the
// stop waiting until systemd's 90 s SIGKILL, which killed the install midway, and the Control Panel answered no one
// meanwhile. So the restart waits until the platform is idle: no Control Panel lifecycle operation (install, update,
// uninstall, restore, setup) and no Spine backup or restore holds the lifecycle lock, no platform backup or restore
// holds the Control Panel's backup operation lock, and no System update or recovery owns the platform. It holds the
// admission gate, the lifecycle lock and the backup operation lock exclusively while it restarts, so none can start
// under it; they wait at the gate and run in the new process (a backup or restore asked for in that moment finds its
// lock busy and is refused before it writes anything). Requests that arrive while a restart waits share it.
//
// The wait has an end (maxWait, 6 hours). Locks say that something holds them, not that it is making progress: an
// install that hangs inside the Control Panel, a lifecycle directory that cannot be read and a lock file in an
// unexpected state all kept the restart waiting for ever, and with it whatever asked for it (a new address, new
// YouEye ID clients). After maxWait the restart is made without the locks, and the log says so. Six hours is longer
// than any install and any System update (its coordinator ends after 4 hours). Two things are never restarted
// under:
//
//   - a System update or recovery that owns the platform. It restarts the Control Panel itself, the Control Panel is
//     closed while it does, and it ends by itself (its coordinator, the watchdog, its recovery);
//   - a platform backup or restore (the backup operation lock is held). A restore of a large box and a backup to a
//     slow drive can take longer than six hours, and a restart there leaves a restore half-way or the only complete
//     copy unstored. Until 0.6.15 the bound cut them off. The lock is a kernel lease of the Control Panel's process,
//     so it is held exactly as long as that process is in the backup or restore. When the wait ends while it is
//     held, the six hours start again: what holds the other locks after the backup has ended gets its full time.
//     A backup or restore that hangs therefore keeps the restart waiting; restarting the Control Panel's service or
//     the box ends it, and the restart is made then. That must not go unseen (the only sign was a log line every
//     six hours): from the first time the wait ends under a backup or restore, the log says so once an hour
//     (heldReport), and status() reports since when, which the Control Panel's health monitor shows the owner
//     as an issue (GET /api/control/restart, lib/health/monitor.ts) until the restart is made or the lock is free.
//
// A restart is made only when the Control Panel's container runs (ready). After a boot Spine's API service starts
// before `youeye-control` does, and the resumed restart used up its attempts against a container that was not
// there yet; now it waits for the container and counts no failure meanwhile. A restart that then fails (Incus
// busy, systemd in the container not up yet) is tried again, restartAttempts times with a growing pause, and the
// record of the waiting restart is removed only when the service has been started again: a Spine that restarts in
// between, or an `api serve` that starts later, makes the restart.
//
// The backup operation lock is the Control Panel's kernel lease for a whole backup set or restore
// (lib/backup/platform-backup.ts): a platform backup takes the lifecycle lock once per archive and lets go of it
// between archives, so a System update can run between two archives instead of waiting for the whole set; only the
// restart, which would leave the set "creating" with half its archives, waits for the whole set.
type controlRestarter struct {
	// tryIdle takes the platform's lifecycle locks exclusively when nothing holds them (ok false: busy, try later).
	tryIdle func() (release func(), ok bool, err error)
	// restart restarts the Control Panel service and returns when systemd has started it again.
	restart func(ctx context.Context) error
	// kill ends what is left of a stop that outlasts stopGrace (requests that are not lifecycle work: the locks are
	// held), and start makes sure the service runs afterwards.
	kill  func() error
	start func(ctx context.Context) error
	// poll is how often a waiting restart tries again; stopGrace is how long a stop may wait for open requests (a user
	// operation that waits at the gate gives up after 30 s, so an idle stop ends well before).
	poll      time.Duration
	stopGrace time.Duration
	logf      func(format string, args ...interface{})
	// maxWait is how long a restart waits for the platform to be idle before it restarts anyway (0: for ever).
	// systemOwns reports that a System update or recovery owns the platform: nothing is restarted under it.
	maxWait    time.Duration
	systemOwns func() bool
	// backupHeld reports that a platform backup or restore holds the backup operation lock: it is never restarted
	// under either (nil: not asked). It is asked only once maxWait has passed.
	backupHeld func() bool
	// heldReport is how often a restart that waits past maxWait under a backup or restore looks at the lock again
	// and says so in the log (0: controlRestartHeldReport).
	heldReport time.Duration
	// ready reports that the Control Panel's container runs (nil: not asked). A restart waits for it, readyPoll
	// between two looks (0: poll).
	ready     func() bool
	readyPoll time.Duration
	// A restart that fails is tried again after retryWait, then twice that, and so on (at most retryMax),
	// restartAttempts times in all.
	restartAttempts int
	retryWait       time.Duration
	retryMax        time.Duration

	// pendingPath records a waiting restart on Data, so a Spine restart in the meantime does not drop it ("" in tests
	// that do not need it).
	pendingPath string

	mu      sync.Mutex
	waiting bool
	// waiters are told how the restart that waits now ended (scheduleAndWait): nil once it has been made, the last
	// error when it was given up.
	waiters []chan error
	// restarting: the restart is being made now; failed: why the last one was given up ("" once asked for again).
	restarting bool
	failed     string
	// askedAt is when the restart that waits was asked for; heldSince is when its longest wait first ended under a
	// backup or restore (zero: it has not, or that one has ended).
	askedAt   time.Time
	heldSince time.Time
}

// controlRestartStatus is what GET /api/control/restart answers.
type controlRestartStatus struct {
	// Waiting: a restart was asked for and has not been made.
	Waiting      bool   `json:"waiting"`
	WaitingSince string `json:"waiting_since,omitempty"`
	// BackupHeldSince: the restart has waited its longest wait and a platform backup or restore still runs; since
	// when that is known. A backup or restore that hangs shows here and nowhere else.
	BackupHeldSince string `json:"backup_held_since,omitempty"`
	// Restarting: the restart is being made now. Failed: the last restart failed every try and was given up until
	// Spine's API service starts again (cleared by the next request).
	Restarting bool   `json:"restarting"`
	Failed     string `json:"failed,omitempty"`
}

func (r *controlRestarter) status() controlRestartStatus {
	out := controlRestartStatus{}
	if r == nil {
		return out
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	out.Restarting, out.Failed = r.restarting, r.failed
	if !r.waiting {
		return out
	}
	out.Waiting = true
	if !r.askedAt.IsZero() {
		out.WaitingSince = r.askedAt.UTC().Format(time.RFC3339)
	}
	if !r.heldSince.IsZero() {
		out.BackupHeldSince = r.heldSince.UTC().Format(time.RFC3339)
	}
	return out
}

// setHeld records (or, with the zero time, clears) since when the restart waits under a backup or restore.
func (r *controlRestarter) setHeld(since time.Time) {
	r.mu.Lock()
	r.heldSince = since
	r.mu.Unlock()
}

// controlRestartPendingPath: a restart was asked for and has not run yet (resumed by the next `api serve`).
const controlRestartPendingPath = "/var/lib/youeye/control/.restart-pending"

// controlRestartMaxWait, controlRestartHeldReport: see controlRestarter.
const (
	controlRestartMaxWait    = 6 * time.Hour
	controlRestartHeldReport = time.Hour
)

// controlBackupOperationLock is the Control Panel's backup operation lock (BACKUP_ROOT/.operation.flock), held for a
// whole platform backup set or restore.
const controlBackupOperationLock = "/var/lib/youeye/backups/.operation.flock"

func newControlRestarter(containerName string) *controlRestarter {
	// youeye-control is an OCI container: its one process is the Control Panel, so restarting the container
	// restarts it.
	parts := corepart.Native()
	return &controlRestarter{
		tryIdle: func() (func(), bool, error) {
			return holdPlatformIdle(systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}, controlBackupOperationLock)
		},
		restart: func(ctx context.Context) error { return parts.Restart(ctx, containerName) },
		kill: func() error {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if output, err := exec.CommandContext(ctx, "incus", "stop", "--force", containerName).CombinedOutput(); err != nil {
				return fmt.Errorf("stop %s: %w: %s", containerName, err, strings.TrimSpace(string(output)))
			}
			return nil
		},
		start:     func(ctx context.Context) error { return parts.Start(ctx, containerName) },
		poll:      time.Second,
		stopGrace: 45 * time.Second,
		maxWait:   controlRestartMaxWait,
		systemOwns: func() bool {
			// A reservation that cannot be read is not one: it must not hold the restart for ever.
			_, err := (systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}).Read()
			return err == nil
		},
		backupHeld: func() bool {
			// Asked only after maxWait, when the answer "free" is followed by the restart at once: the moment
			// in which this look holds the lock itself cannot refuse a backup that would have run.
			release, busy, err := tryExclusiveLock(controlBackupOperationLock)
			if err == nil && !busy {
				release()
			}
			return busy
		},
		ready: func() bool {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			output, err := exec.CommandContext(ctx, "incus", "list", "^"+containerName+"$", "--format", "csv", "-c", "s").Output()
			return err == nil && strings.TrimSpace(string(output)) == "RUNNING"
		},
		readyPoll:       5 * time.Second,
		restartAttempts: 6,
		retryWait:       10 * time.Second,
		retryMax:        5 * time.Minute,
		logf:            func(format string, args ...interface{}) { logging.Linef("control-restart", "", format, args...) },
		pendingPath:     controlRestartPendingPath,
	}
}

// processRestarter is `api serve`'s restarter (NewServer). A command that runs beside it (deploy, network refresh)
// asks it for the restart instead (RestartControlPanelWhenIdle), so the restart is still made when the command ends or
// stops waiting; only when Spine's API service does not answer does the command make one itself (ownRestarter).
var (
	processRestarterMu sync.Mutex
	processRestarter   *controlRestarter
	ownRestarter       *controlRestarter
)

func setProcessRestarter(r *controlRestarter) {
	processRestarterMu.Lock()
	processRestarter = r
	processRestarterMu.Unlock()
}

func serveRestarter() *controlRestarter {
	processRestarterMu.Lock()
	defer processRestarterMu.Unlock()
	return processRestarter
}

func commandRestarter() *controlRestarter {
	processRestarterMu.Lock()
	defer processRestarterMu.Unlock()
	if ownRestarter == nil {
		ownRestarter = newCommandRestarter()
	}
	return ownRestarter
}

// newCommandRestarter makes a command's own restarter (a variable so tests can stand in for it).
var newCommandRestarter = func() *controlRestarter { return newControlRestarter(corepart.Control) }

// restartPendingFile is the restart's record on Data (a variable so tests can move it).
var restartPendingFile = controlRestartPendingPath

// serveRestartPoll is how often a command asks `api serve` whether the restart it asked for has been made.
var serveRestartPoll = 2 * time.Second

// RestartControlPanelWhenIdle restarts the Control Panel the way every restart Spine asks for is made (the
// restarter: once no app or platform work runs, so an install or update is never cut off; a request already waiting
// is shared) and returns when it has been started again, or with ctx's error when ctx ends first (the restart then
// stays asked for, and `api serve` makes it). Inside `api serve` its own restarter makes it; a command asks `api
// serve` through its socket (socketPath). The caller must hold no platform lifecycle admission of its own: the
// restart waits for it.
func RestartControlPanelWhenIdle(ctx context.Context, socketPath string) error {
	if own := serveRestarter(); own != nil {
		return own.scheduleAndWait(ctx, 0)
	}
	client := serveClient(socketPath)
	ask := func() error { return askServe(ctx, client, http.MethodPost, "/api/control/restart?delay=1", nil) }
	askErr := ask()
	if serveAbsent(askErr) {
		// Spine's API service does not run (a first deploy): the command makes the restart itself. Its record stays on
		// Data if the command ends first, and the next `api serve` makes it.
		return commandRestarter().scheduleAndWait(ctx, 0)
	}
	// Any other failure (a slow or refused answer) may or may not have reached the service, so no status is trusted
	// until an ask has been taken: asking again is safe, the service shares a restart that is already waiting.
	asked := askErr == nil
	var absentSince time.Time
	for first := true; ; first = false {
		if !first {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(serveRestartPoll):
			}
			if !asked {
				if askErr = ask(); askErr == nil {
					asked = true
				}
			}
		}
		var status servedStatus
		err := askErr
		if asked {
			status, err = serveStatus(ctx, client)
		}
		switch {
		case err == nil:
			absentSince = time.Time{}
			if status.done() {
				if status.Failed != "" {
					return fmt.Errorf("%s; Spine's API service tries again when it starts again", status.Failed)
				}
				return nil
			}
		case serveAbsent(err):
			// The service stopped (it restarts: its successor resumes the restart from its record). Stopped for good,
			// the command makes the restart after a minute instead of waiting its whole bound.
			if absentSince.IsZero() {
				absentSince = time.Now()
			} else if time.Since(absentSince) >= serveAbsentLimit {
				return commandRestarter().scheduleAndWait(ctx, 0)
			}
		}
	}
}

// serveAbsentLimit is how long a command waits for a stopped Spine API service to come back before it restarts the
// Control Panel itself (a variable so tests can shorten it).
var serveAbsentLimit = time.Minute

// serveAbsent: the socket is not there or nothing listens on it (as opposed to a slow or refused answer).
func serveAbsent(err error) bool {
	var opErr *net.OpError
	return err != nil && (errors.As(err, &opErr) && opErr.Op == "dial" || errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ENOENT))
}

// servedStatus is the restart status as a command reads it. Restarting is nil from an `api serve` older than the
// field, which said waiting=false while it made the restart: then the record on Data, removed once the restart is
// made, says whether it is done.
type servedStatus struct {
	Waiting    bool   `json:"waiting"`
	Restarting *bool  `json:"restarting"`
	Failed     string `json:"failed"`
}

func (s servedStatus) done() bool {
	if s.Waiting {
		return false
	}
	if s.Restarting == nil {
		_, err := os.Stat(restartPendingFile)
		return err != nil
	}
	return !*s.Restarting
}

// owed: a restart is asked for and not made: waiting, being made, or given up until the service starts again.
func (s servedStatus) owed() bool {
	return !s.done() || s.Failed != ""
}

func serveStatus(ctx context.Context, client *http.Client) (servedStatus, error) {
	var status servedStatus
	err := askServe(ctx, client, http.MethodGet, "/api/control/restart", &status)
	return status, err
}

// AskControlPanelRestart asks for a Control Panel restart without waiting for it: `api serve`'s restarter makes it
// once no app or platform work runs (the caller's own included). Inside `api serve` it is asked of its restarter, from
// a command through the socket; when Spine's API service does not answer, its record is left on Data for the next
// `api serve` to make.
func AskControlPanelRestart(socketPath string) error {
	if own := serveRestarter(); own != nil {
		own.schedule(0)
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := askServe(ctx, serveClient(socketPath), http.MethodPost, "/api/control/restart?delay=1", nil)
	if err == nil {
		return nil
	}
	if !serveAbsent(err) {
		// The service runs and did not answer in time: it may have taken the request. Its record (written when it
		// takes one) is what the next `api serve` resumes; the caller says it as an issue and its next pass asks again.
		return fmt.Errorf("asking Spine's API service for the Control Panel restart: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(restartPendingFile), 0700); err != nil {
		return err
	}
	return os.WriteFile(restartPendingFile, []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0600)
}

// ControlRestartComing reports that a Control Panel restart is coming as `api serve` (socketPath) says it (it waits
// for app work, or is being made): false when it does not answer, since then nothing makes the restart (its record
// waits for the next `api serve`). The CLI waits for it before an address change and while the Control Panel does
// not answer (control_helpers.go).
func ControlRestartComing(socketPath string) bool {
	return restartState(socketPath, servedStatus.coming, false)
}

// ControlRestartOwed reports that a Control Panel restart was asked for and has not been made: coming, or given up
// until Spine's API service starts again (whoever needs the Control Panel restarted asks again).
func ControlRestartOwed(socketPath string) bool {
	return restartState(socketPath, servedStatus.owed, true)
}

func (s servedStatus) coming() bool { return !s.done() }

func restartState(socketPath string, read func(servedStatus) bool, record bool) bool {
	if own := serveRestarter(); own != nil {
		status := own.status()
		restarting := status.Restarting
		return read(servedStatus{Waiting: status.Waiting, Restarting: &restarting, Failed: status.Failed})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if status, err := serveStatus(ctx, serveClient(socketPath)); err == nil {
		return read(status)
	}
	if !record {
		return false
	}
	_, err := os.Stat(restartPendingFile)
	return err == nil
}

func serveClient(socketPath string) *http.Client {
	return &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
	}}}
}

func askServe(ctx context.Context, client *http.Client, method, path string, into interface{}) error {
	req, err := http.NewRequestWithContext(ctx, method, "http://youeye"+path, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("Spine API answered %s", resp.Status)
	}
	if into == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(into)
}

// resume schedules the restart a previous `api serve` was waiting to make.
func (r *controlRestarter) resume() {
	if r == nil || r.pendingPath == "" {
		return
	}
	if _, err := os.Stat(r.pendingPath); err == nil {
		r.logf("resuming the Control Panel restart asked for before Spine restarted")
		r.schedule(0)
	}
}

// schedule starts a restart after delay, unless one is already waiting (it is shared: it has not restarted yet, so
// it includes whatever the caller changed). It never blocks.
func (r *controlRestarter) schedule(delay time.Duration) {
	r.scheduleWith(delay, nil)
}

// scheduleAndWait is schedule for a caller that needs the Control Panel restarted before it goes on (Spine's own
// changes to its folder: a new host address, a new token). It returns once the restart that waits now (its own, or
// one already waiting, which includes the caller's change) has been made, with the error when it was given up, or
// ctx's error when ctx ends first: the restart then stays asked for, and is made as before.
func (r *controlRestarter) scheduleAndWait(ctx context.Context, delay time.Duration) error {
	done := make(chan error, 1)
	r.scheduleWith(delay, done)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *controlRestarter) scheduleWith(delay time.Duration, done chan error) {
	r.mu.Lock()
	if done != nil {
		r.waiters = append(r.waiters, done)
	}
	if r.waiting {
		r.mu.Unlock()
		return
	}
	r.waiting = true
	r.failed = ""
	r.askedAt, r.heldSince = time.Now(), time.Time{}
	r.mu.Unlock()
	if r.pendingPath != "" {
		if err := os.MkdirAll(filepath.Dir(r.pendingPath), 0700); err == nil {
			_ = os.WriteFile(r.pendingPath, []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0600)
		}
	}
	go r.run(delay)
}

func (r *controlRestarter) run(delay time.Duration) {
	time.Sleep(delay)
	started := time.Now()
	// waitFrom is where the longest wait counts from: the start, or the last time it ended under a backup or restore.
	waitFrom := started
	lastReport := started
	// heldSince: the longest wait first ended under a backup or restore then (zero: not so far, or that one has
	// ended); heldLook is the last look at its lock since.
	var heldSince, heldLook time.Time
	heldReport := r.heldReport
	if heldReport <= 0 {
		heldReport = controlRestartHeldReport
	}
	failures := 0
	// containerRuns: ready has said yes since the last failure. It is asked before the locks are tried, so the
	// look (an incus command) never keeps work out.
	containerRuns, saidWaiting := r.ready == nil, false
	for {
		if !containerRuns {
			if containerRuns = r.ready(); !containerRuns {
				// Nothing to restart yet (after a boot the container starts after this service): not a failure.
				if !saidWaiting {
					r.logf("the Control Panel's container is not running yet; its restart waits for it")
					saidWaiting = true
				}
				pause := r.readyPoll
				if pause <= 0 {
					pause = r.poll
				}
				time.Sleep(pause)
				continue
			}
		}
		release, ok, err := r.tryIdle()
		if err != nil && time.Since(lastReport) >= 5*time.Minute {
			r.logf("cannot read the platform lifecycle, still waiting to restart the Control Panel: %v", err)
			lastReport = time.Now()
		}
		forced := false
		if !ok && !heldSince.IsZero() && time.Since(heldLook) >= heldReport && r.backupHeld != nil {
			// Once an hour, not every six: a backup or restore that hangs keeps this waiting for ever, by design,
			// and somebody has to learn of it.
			heldLook = time.Now()
			if r.backupHeld() {
				r.logf("a platform backup or restore is still running; the Control Panel restart asked for %s ago has waited for it past its longest wait since %s. If it hangs, restarting the Control Panel's service or the box ends it", time.Since(started).Round(time.Minute), heldSince.UTC().Format(time.RFC3339))
				waitFrom, lastReport = time.Now(), time.Now()
			} else {
				// It has ended: what holds the other locks now gets the longest wait from the last look that met it.
				heldSince = time.Time{}
				r.setHeld(heldSince)
			}
		}
		if !ok && r.maxWait > 0 && time.Since(waitFrom) >= r.maxWait {
			if r.systemOwns != nil && r.systemOwns() {
				if time.Since(lastReport) >= 5*time.Minute {
					r.logf("a System update or recovery owns the platform; the Control Panel restart asked for %s ago waits for its end", time.Since(started).Round(time.Minute))
					lastReport = time.Now()
				}
			} else if r.backupHeld != nil && r.backupHeld() {
				r.logf("a platform backup or restore is still running; the Control Panel restart asked for %s ago does not cut it off and waits for its end", time.Since(started).Round(time.Minute))
				waitFrom, lastReport, heldLook = time.Now(), time.Now(), time.Now()
				if heldSince.IsZero() {
					heldSince = heldLook
					r.setHeld(heldSince)
				}
			} else {
				forced, release = true, func() {}
			}
		}
		if forced {
			reason := "app or platform work has not ended"
			if err != nil {
				reason = "the platform lifecycle cannot be read (" + err.Error() + ")"
			}
			r.logf("restarting the Control Panel WITHOUT waiting any longer: %s after %s; work that still runs in it is cut off", reason, time.Since(started).Round(time.Minute))
		}
		if ok || forced {
			// A request from here on wants a restart after its own change, which this one may precede.
			r.mu.Lock()
			r.waiting = false
			r.restarting = true
			r.heldSince = time.Time{}
			waiters := r.waiters
			r.waiters = nil
			r.mu.Unlock()
			heldSince = time.Time{}
			// Only a first try waited for work; a retry waited for its own pause and has said so.
			if waited := time.Since(started); ok && failures == 0 && waited >= 2*time.Second {
				r.logf("restarting the Control Panel after %s of app or platform work", waited.Round(time.Second))
			}
			restartErr := r.restartNow()
			release()
			// restarting ends in the same step that says how: made, given up, or waiting again for its next try, so
			// whoever asks the status in between never reads "not asked for".
			if restartErr == nil {
				// Only now: until the service runs again, the next `api serve` would have to make this restart.
				// A request that arrived meanwhile has written the record again and waits itself.
				r.mu.Lock()
				r.restarting = false
				if !r.waiting && r.pendingPath != "" {
					_ = os.Remove(r.pendingPath)
				}
				r.mu.Unlock()
				tell(waiters, nil)
				return
			}
			failures++
			// The container may be what is missing: look before the next try.
			containerRuns = r.ready == nil
			if r.restartAttempts > 0 && failures >= r.restartAttempts {
				r.logf("the Control Panel restart failed %d times (%v); giving up until Spine's API service starts again", failures, restartErr)
				r.mu.Lock()
				r.restarting = false
				if !r.waiting {
					r.failed = restartErr.Error()
				}
				r.mu.Unlock()
				tell(waiters, restartErr)
				return
			}
			pause := r.retryWait << (failures - 1)
			if pause <= 0 || (r.retryMax > 0 && pause > r.retryMax) {
				pause = r.retryMax
			}
			if pause <= 0 {
				pause = r.poll
			}
			r.logf("the Control Panel restart failed (%v); trying again in %s", restartErr, pause)
			r.mu.Lock()
			// Whoever waits for this restart waits for its next try (or for the newer request's restart).
			r.waiters = append(r.waiters, waiters...)
			r.restarting = false
			if r.waiting {
				// A newer request waits already: its restart is this one too.
				r.mu.Unlock()
				return
			}
			r.waiting = true
			r.mu.Unlock()
			time.Sleep(pause)
			continue
		}
		if err == nil && time.Since(lastReport) >= 5*time.Minute {
			r.logf("app or platform work is running; the Control Panel restarts when it ends")
			lastReport = time.Now()
		}
		time.Sleep(r.poll)
	}
}

// tell gives each waiter the outcome of the restart it waited for.
func tell(waiters []chan error, err error) {
	for _, waiter := range waiters {
		waiter <- err
	}
}

// restartNow restarts the service and returns nil when it has been started again.
func (r *controlRestarter) restartNow() error {
	ctx, cancel := context.WithTimeout(context.Background(), r.stopGrace)
	err := r.restart(ctx)
	deadline := errors.Is(ctx.Err(), context.DeadlineExceeded)
	cancel()
	if err == nil {
		return nil
	}
	if !deadline {
		return err
	}
	// Only open requests keep the stop waiting now: no lifecycle work runs while the locks are held.
	r.logf("the Control Panel did not stop within %s; ending its remaining requests", r.stopGrace)
	if err := r.kill(); err != nil {
		r.logf("kill failed: %v", err)
	}
	startCtx, cancelStart := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancelStart()
	if err := r.start(startCtx); err != nil {
		return fmt.Errorf("start after the restart: %w", err)
	}
	return nil
}

// holdPlatformIdle takes the admission gate and the lifecycle lock of the Control Panel's lifecycle directory
// exclusively without waiting (the protocol of systemupdate.CoreLifecycleBarrier: ordinary work holds the lifecycle
// lock shared and passes the gate shared; an exclusive holder of the gate keeps new work out), then the backup
// operation lock (backupLock, "" for none), and checks that no System update or recovery owns the platform. ok is
// false when anything holds them or one does. The backup lock comes last: a platform backup holds it and then waits
// at the gate for each archive, so it is never waited for while holding the gate.
func holdPlatformIdle(barrier systemupdate.CoreLifecycleBarrier, backupLock string) (release func(), ok bool, err error) {
	gate, busy, err := tryExclusiveLock(filepath.Join(barrier.Root, "core-admission.flock"))
	if err != nil || busy {
		return nil, false, err
	}
	lifecycle, busy, err := tryExclusiveLock(filepath.Join(barrier.Root, "core-lifecycle.flock"))
	if err != nil || busy {
		gate()
		return nil, false, err
	}
	backup := func() {}
	if backupLock != "" {
		backup, busy, err = tryExclusiveLock(backupLock)
		if err != nil || busy {
			lifecycle()
			gate()
			if err != nil {
				return nil, false, fmt.Errorf("backup operation lock: %w", err)
			}
			return nil, false, nil
		}
	}
	release = func() { backup(); lifecycle(); gate() }
	if _, err := barrier.Read(); !errors.Is(err, os.ErrNotExist) {
		release()
		if err != nil {
			return nil, false, fmt.Errorf("System lifecycle reservation: %w", err)
		}
		return nil, false, nil
	}
	// An independent copy's reservation does not count: the copy itself changes the destination's address and waits
	// for the restart that loads it (lib/copy/platform.ts).
	return release, true, nil
}

// PlatformIdle reports whether the platform is idle now by holdPlatformIdle's non-waiting try (the admission gate,
// the lifecycle lock and the backup operation lock, and no System reservation), and lets go at once.
func PlatformIdle(barrier systemupdate.CoreLifecycleBarrier, backupLock string) (bool, error) {
	release, ok, err := holdPlatformIdle(barrier, backupLock)
	if ok {
		release()
	}
	return ok, err
}

// tryExclusiveLock flocks path exclusively without waiting. The file must be what the lifecycle protocol keeps
// there: a private, empty regular file owned by this user (it is created so when missing, as the others do).
func tryExclusiveLock(path string) (release func(), busy bool, err error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, false, err
	}
	fd, err := syscall.Open(path, syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return nil, false, err
	}
	file := os.NewFile(uintptr(fd), path)
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, false, err
	}
	stat, statOK := info.Sys().(*syscall.Stat_t)
	if !statOK || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() != 0 || stat.Nlink != 1 || int(stat.Uid) != os.Geteuid() {
		file.Close()
		return nil, false, fmt.Errorf("unsafe app lifecycle lock %s", path)
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, true, nil
		}
		return nil, false, err
	}
	return func() { _ = syscall.Flock(fd, syscall.LOCK_UN); _ = file.Close() }, false, nil
}
