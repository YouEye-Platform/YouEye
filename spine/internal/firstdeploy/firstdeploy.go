// Package firstdeploy is the part of a box's first start that waits: for a
// network, for the release server, and for the release's own System image. The
// deployment itself is the boot step first-deploy.sh, which runs once all
// three are there.
//
// Waiting is not failing. It has no limit and uses up no attempt; it says in
// one sentence what is missing (first-deploy/progress.json, state "waiting"),
// and it leaves first-deploy/lock free, so the person can change the network
// at the box meanwhile. What goes wrong on the box itself still counts as an
// attempt, up to eight, and then waits for Try again.
package firstdeploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const (
	// ProgressSchema is first-deploy/progress.json's.
	ProgressSchema = "youeye.installer.progress.v1"
	// MaxAttempts is how often a first deployment is tried by itself.
	MaxAttempts = 8
	// DeployLimit bounds one attempt, from the moment the network is ready.
	DeployLimit = 4 * time.Hour

	poll = time.Second
	// settle is how long a start may take to get its network before the box
	// says that it waits; it looks more often then.
	settle      = 15 * time.Second
	settleEvery = 2 * time.Second
	lookEvery   = 10 * time.Second
	// The release server is asked no more often than this, and less often once
	// it said there were too many requests or while only a new release helps.
	askEvery       = 30 * time.Second
	askEverySlower = 5 * time.Minute
)

// stopGrace is how long a failure waits for the signal that explains it.
var stopGrace = 500 * time.Millisecond // shorter in tests

// Why the box waits (progress.json's reason).
const (
	NoCable        = "no_cable"
	NoAddress      = "no_address"
	NoInternet     = "no_internet"
	Clock          = "clock"
	WiFi           = "wifi"
	ReleaseServer  = "release_server"
	NewerInstaller = "newer_installer"
	OldInstaller   = "old_installer"
)

// Progress is first-deploy/progress.json. Reason is there only while State is
// "waiting", Title also where the stop has its own words.
type Progress struct {
	Schema    string `json:"schema"`
	Operation string `json:"operation"`
	State     string `json:"state"`
	Stage     string `json:"stage"`
	Detail    string `json:"detail"`
	Percent   int    `json:"percent"`
	Attempt   int    `json:"attempt"`
	UpdatedAt string `json:"updated_at"`
	Reason    string `json:"reason,omitempty"`
	Title     string `json:"title,omitempty"`
}

// Wait is a reason to wait. Slower says the release server asked for fewer
// requests.
type Wait struct {
	Reason string
	Detail string
	Slower bool
	Cause  error
}

func (w *Wait) Error() string { return w.Detail }

// NetworkFailure is the network step's finding: a code of network.sh.
type NetworkFailure struct{ Code string }

func (f *NetworkFailure) Error() string { return "the network check found " + f.Code }

// Stop is a failure that trying again by itself can't change; it goes straight
// to "needs attention" and says why. Try again still starts over.
type Stop struct{ Title, Detail string }

func (s *Stop) Error() string { return s.Detail }

// Runner runs a first deployment. Its functions are the box's; tests replace
// them.
type Runner struct {
	Dir string // first-deploy on State
	// Confirm keeps the running System as the one that starts.
	Confirm func(context.Context) error
	// ChangeOpen says a network change is not finished.
	ChangeOpen func() bool
	// Network looks once at the network; a *NetworkFailure says what is missing.
	Network func(context.Context) error
	// Choose chooses the release, once (a *Wait when it can't yet).
	Choose func(context.Context) error
	// Image brings the System up to the chosen release's image. restart: the
	// box restarts now.
	Image func(ctx context.Context, progress func(detail string, percent int)) (restart bool, err error)
	// Deploy runs first-deploy.sh.
	Deploy func(context.Context) error
	// Links describes the ports and their cables; any change is looked at at
	// once. Cabled says one of the wired ones has a cable.
	Links  func() (links string, cabled bool)
	OnWiFi func() bool
	Radio  func() bool
	// Chosen says the saved setting names one wired port.
	Chosen func() bool
	// Limit replaces DeployLimit in tests.
	Limit time.Duration
	// Address is the box's address now, or "".
	Address func() string
	Now     func() time.Time
	Sleep   func(context.Context, time.Duration) error
	Log     func(format string, args ...any)
}

// Run waits until the box can be set up, and sets it up. An error is a failed
// attempt: systemd starts the step again.
func (r Runner) Run(ctx context.Context) error {
	if err := os.MkdirAll(r.Dir, 0o700); err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(r.Dir, "complete")); err == nil {
		return nil
	}
	last := r.read()
	if last.State == "needs_attention" && last.Attempt >= MaxAttempts {
		return nil // until Try again
	}
	if last.Stage == "" || last.Stage == "system_restart" {
		if err := r.write(Progress{State: "running", Stage: "network", Detail: "Checking the network connection", Percent: 5, Attempt: last.Attempt}); err != nil {
			return err
		}
	}
	if err := r.Confirm(ctx); err != nil {
		return r.failed(ctx, "starting", err)
	}
	started := r.Now()
	for {
		wait, again, err := r.step(ctx)
		if err != nil || !again {
			return err
		}
		if wait == nil { // someone else has the network in hand
			if err := r.Sleep(ctx, poll); err != nil {
				return err
			}
			continue
		}
		settling := !wait.online() && r.Now().Sub(started) < settle
		if !settling {
			if err := r.waiting(wait); err != nil {
				return err
			}
		}
		if err := r.pause(ctx, wait, settling); err != nil {
			return err
		}
	}
}

// pause waits until it is time to look again: at once when a cable or an
// address appeared, else after a while.
func (r Runner) pause(ctx context.Context, wait *Wait, settling bool) error {
	now := r.Now()
	next, soonest := now.Add(lookEvery), now
	switch {
	case wait.online():
		next, soonest = now.Add(askEvery), now.Add(askEvery)
		if wait.Slower || wait.Reason != ReleaseServer {
			next = now.Add(askEverySlower)
		}
	case settling:
		next = now.Add(settleEvery)
	}
	links, _ := r.Links()
	for r.Now().Before(next) {
		if err := r.Sleep(ctx, poll); err != nil {
			return err
		}
		current, cabled := r.Links()
		if current == links {
			continue
		}
		links = current
		if !cabled && !r.OnWiFi() {
			return nil // the last cable was pulled: say so
		}
		if next.After(soonest) {
			next = soonest
		}
	}
	return nil
}

// online: the box reached the release server's side of the question, so
// looking again means asking it again.
func (w *Wait) online() bool {
	return w.Reason == ReleaseServer || w.Reason == NewerInstaller || w.Reason == OldInstaller
}

// step goes as far as it can now. again false is the end of this run; again
// with no reason means the network is being changed at the box right now.
func (r Runner) step(ctx context.Context) (wait *Wait, again bool, err error) {
	lock, err := os.OpenFile(filepath.Join(r.Dir, "lock"), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, false, r.failed(ctx, "starting", err)
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil || r.ChangeOpen() {
		return nil, true, nil
	}
	if _, err := os.Stat(filepath.Join(r.Dir, "complete")); err == nil {
		return nil, false, nil
	}
	if err := r.Network(ctx); err != nil {
		if wait := r.missing(err); wait != nil {
			return wait, true, nil
		}
		return nil, false, r.failed(ctx, "network", err)
	}
	if last := r.read(); last.State == "waiting" && !(&Wait{Reason: last.Reason}).online() {
		// The network is back: the screens stop asking for it.
		if err := r.write(Progress{State: "running", Stage: "core_selection", Detail: "Looking up the release", Percent: last.Percent, Attempt: last.Attempt}); err != nil {
			return nil, false, err
		}
	}
	if err := r.Choose(ctx); err != nil {
		if errors.As(err, &wait) {
			return wait, true, nil
		}
		return nil, false, r.failed(ctx, "core_selection", err)
	}
	restart, err := r.Image(ctx, func(detail string, percent int) {
		if err := r.write(Progress{State: "running", Stage: "system_image", Detail: detail, Percent: percent, Attempt: r.read().Attempt}); err != nil {
			r.Log("first start: the progress could not be saved: %v", err)
		}
	})
	if err != nil {
		if errors.As(err, &wait) {
			return wait, true, nil
		}
		return nil, false, r.failed(ctx, "system_image", err)
	}
	if restart {
		return nil, false, r.write(Progress{State: "running", Stage: "system_restart", Detail: "Restarting into the new System", Percent: 31, Attempt: r.read().Attempt})
	}
	return r.deploy(ctx)
}

// deploy runs one attempt. An attempt that failed because the network went
// away is not counted; the box waits for the network and tries again.
func (r Runner) deploy(ctx context.Context) (*Wait, bool, error) {
	limit := DeployLimit
	if r.Limit > 0 {
		limit = r.Limit
	}
	limited, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	err := r.Deploy(limited)
	last := r.read()
	if err == nil && last.State != "needs_attention" {
		return nil, false, nil
	}
	if err := r.stopping(ctx); err != nil {
		return nil, false, err
	}
	if wait := r.missing(r.Network(ctx)); wait != nil {
		r.Log("first start: the network went away during the deployment (%v); this attempt doesn't count", err)
		last.Attempt = max(last.Attempt-1, 0)
		title, detail := r.say(wait)
		return wait, true, r.write(Progress{State: "waiting", Stage: "network", Reason: wait.Reason, Title: title, Detail: detail, Percent: last.Percent, Attempt: last.Attempt})
	}
	if limited.Err() != nil {
		// It was stopped in the middle, so it could not write how it ended.
		last.Attempt = max(last.Attempt-1, 0)
		if writeErr := r.write(last); writeErr != nil {
			return nil, false, writeErr
		}
		return nil, false, r.failed(ctx, last.Stage, fmt.Errorf("the deployment took longer than %s", limit))
	}
	return nil, false, err
}

// missing turns the network step's finding into a reason to wait; nil when
// there is none, or when waiting would not help (an unusable setting).
func (r Runner) missing(err error) *Wait {
	var failure *NetworkFailure
	if !errors.As(err, &failure) {
		return nil
	}
	wait := &Wait{Cause: err}
	switch failure.Code {
	case "link_down", "no_adapter":
		wait.Reason = NoCable
		if r.OnWiFi() {
			wait.Reason = WiFi
		}
	case "address_unavailable":
		wait.Reason = NoAddress
	case "route_unavailable", "dns_unavailable":
		wait.Reason = NoInternet
	case "clock_unusable":
		wait.Reason = Clock
	case "wifi_failed":
		wait.Reason = WiFi
	case "source_unavailable", "source_invalid":
		wait.Reason, wait.Detail = ReleaseServer, "The release server doesn't answer. The box asks again by itself."
	default:
		return nil
	}
	return wait
}

// say is what the box's screen and the Preparing page show for a reason.
func (r Runner) say(wait *Wait) (title, detail string) {
	switch wait.Reason {
	case NoCable:
		if r.Chosen() {
			// A cable in another port can't be seen: that port is off.
			other := "another port"
			if r.Radio() {
				other += " or a Wi-Fi"
			}
			return "Waiting for the network", "Plug the network cable into the chosen port, or press N to choose " + other + "."
		}
		if r.Radio() {
			return "Waiting for the network", "Plug in a network cable, or press N to choose a Wi-Fi."
		}
		return "Waiting for the network", "Plug in a network cable. Setup goes on by itself."
	case NoAddress:
		if r.OnWiFi() {
			return "Waiting for the network", "The Wi-Fi gives the box no address. Check the router, or press N to choose again."
		}
		return "Waiting for the network", "The cable is in, but the box gets no address. Check the router, or press N to set the address yourself."
	case WiFi:
		return "Waiting for the Wi-Fi", "The box can't join the Wi-Fi. Check the router, or press N to choose again."
	case NoInternet:
		at := ""
		if address := r.Address(); address != "" {
			at = " at " + address
		}
		return "No internet", "The box is connected" + at + " but can't reach the internet. It goes on by itself."
	case Clock:
		return "The clock is wrong", "The box's clock says " + r.Now().UTC().Format("2 January 2006") + ". Set the right date in the computer's firmware settings."
	case NewerInstaller:
		return "Waiting for the release", wait.Detail
	case OldInstaller:
		return "This installer is too old", wait.Detail
	}
	return "Waiting for the release server", wait.Detail
}

func (r Runner) waiting(wait *Wait) error {
	last := r.read()
	title, detail := r.say(wait)
	if last.State == "waiting" && last.Reason == wait.Reason && last.Detail == detail {
		return nil
	}
	if wait.Cause != nil {
		r.Log("first start: waiting (%s): %s (%v)", wait.Reason, detail, wait.Cause)
	} else {
		r.Log("first start: waiting (%s): %s", wait.Reason, detail)
	}
	return r.write(Progress{State: "waiting", Stage: "network", Reason: wait.Reason, Title: title, Detail: detail, Percent: last.Percent, Attempt: last.Attempt})
}

// stopping says whether the box is being turned off or restarted. systemd ends
// the programs of the step together with it, so a program's end may be seen a
// moment before the step's own.
func (r Runner) stopping(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(stopGrace):
		return nil
	}
}

// failed counts one attempt, like first-deploy.sh does for its own failures.
// After the last one the step ends well, so systemd leaves it alone. What a
// shutdown cut off is no failure.
func (r Runner) failed(ctx context.Context, stage string, cause error) error {
	if err := r.stopping(ctx); err != nil {
		return err
	}
	last := r.read()
	r.Log("ERROR: first start: %s: %v", stage, cause)
	next := Progress{State: "retrying", Stage: "retrying", Percent: last.Percent, Attempt: last.Attempt + 1}
	next.Detail = fmt.Sprintf("Attempt %d failed during %s; the appliance will retry", next.Attempt, stage)
	var stop *Stop
	if errors.As(cause, &stop) {
		next.Attempt = MaxAttempts
	}
	if next.Attempt >= MaxAttempts {
		next.State, next.Stage, next.Percent = "needs_attention", "needs_attention", 99
		next.Detail = fmt.Sprintf("First deployment stopped after %d attempts during %s; inspect the journal and retry from Recovery", next.Attempt, stage)
		if stop != nil {
			next.Title, next.Detail = stop.Title, stop.Detail
		}
		return r.write(next)
	}
	return errors.Join(cause, r.write(next))
}

func (r Runner) read() Progress {
	var last Progress
	raw, err := os.ReadFile(r.path())
	if err != nil || json.Unmarshal(raw, &last) != nil {
		return Progress{}
	}
	return last
}

// Deploying says the first start in dir is past its waiting: it downloads the
// new System image or sets the box up, and holds the lock until that ends.
func Deploying(dir string) bool {
	last := Runner{Dir: dir}.read()
	return last.State == "running" && last.Stage != "network" && last.Stage != "core_selection"
}

func (r Runner) path() string { return filepath.Join(r.Dir, "progress.json") }

// write replaces the progress record. The bar never goes back.
func (r Runner) write(next Progress) error {
	next.Schema, next.Operation, next.UpdatedAt = ProgressSchema, "first-deploy", r.Now().UTC().Format(time.RFC3339)
	next.Percent = max(next.Percent, r.read().Percent)
	raw, err := json.Marshal(next)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(r.Dir, ".progress-*") // 0600
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(append(raw, '\n'))
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), r.path())
}
