package firstdeploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func init() { stopGrace = 50 * time.Millisecond }

// box is a computer on a fake clock: a cable, a router, a release server.
type box struct {
	t      *testing.T
	dir    string
	now    time.Time
	start  time.Time
	events []event // what happens when, in order

	code     string // the network step's finding, "" is ready
	links    string
	cabled   bool
	wifi     bool
	radio    bool
	chosen   bool
	choose   error
	image    error
	restart  bool
	change   bool
	deploy   func(b *box, attempt int) error
	attempts []int // the attempt number of each deployment
	looks    []time.Duration
	asks     []time.Duration
	started  time.Duration
	lockBusy bool
}

type event struct {
	at time.Duration
	do func(*box)
}

func newBox(t *testing.T) *box {
	start := time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC)
	return &box{t: t, dir: filepath.Join(t.TempDir(), "first-deploy"), now: start, start: start, code: "link_down", links: "eno1=false"}
}

func (b *box) plug() { b.links, b.cabled, b.code = "eno1=true", true, "" }
func (b *box) pull() { b.links, b.cabled, b.code = "eno1=false", false, "link_down" }

func (b *box) lockFree() bool {
	file, err := os.OpenFile(filepath.Join(b.dir, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		b.t.Fatal(err)
	}
	defer file.Close()
	return syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil
}

func (b *box) runner() Runner {
	return Runner{
		Dir:        b.dir,
		Confirm:    func(context.Context) error { return nil },
		ChangeOpen: func() bool { return b.change },
		Network: func(context.Context) error {
			if b.lockFree() {
				b.t.Error("the network was looked at without the lock")
			}
			b.looks = append(b.looks, b.now.Sub(b.start))
			if b.code == "" || strings.HasPrefix(b.code, "source_") {
				b.asks = append(b.asks, b.now.Sub(b.start))
			}
			switch b.code {
			case "":
				return nil
			case "broken":
				return errors.New("the saved profile is invalid")
			}
			return &NetworkFailure{b.code}
		},
		Choose: func(context.Context) error { return b.choose },
		Image:  func(context.Context, func(string, int)) (bool, error) { return b.restart, b.image },
		Deploy: func(context.Context) error {
			if b.lockFree() {
				b.t.Error("the deployment ran without the lock")
			}
			// As first-deploy.sh counts.
			last := b.progress()
			attempt := last.Attempt + 1
			b.write(Progress{State: "running", Stage: "network", Percent: 5, Attempt: attempt})
			b.attempts = append(b.attempts, attempt)
			b.started = b.now.Sub(b.start)
			var err error
			if b.deploy != nil {
				err = b.deploy(b, attempt)
			}
			if err != nil {
				if attempt >= MaxAttempts {
					b.write(Progress{State: "needs_attention", Stage: "needs_attention", Percent: 99, Attempt: attempt})
					return nil
				}
				b.write(Progress{State: "retrying", Stage: "retrying", Attempt: attempt})
				return err
			}
			if err := os.WriteFile(filepath.Join(b.dir, "complete"), nil, 0o600); err != nil {
				b.t.Fatal(err)
			}
			b.write(Progress{State: "complete", Stage: "complete", Percent: 100, Attempt: attempt})
			return nil
		},
		Links:   func() (string, bool) { return b.links, b.cabled },
		OnWiFi:  func() bool { return b.wifi },
		Radio:   func() bool { return b.radio },
		Chosen:  func() bool { return b.chosen },
		Address: func() string { return "192.168.1.20" },
		Now:     func() time.Time { return b.now },
		Sleep: func(ctx context.Context, wait time.Duration) error {
			if !b.lockBusy && !b.lockFree() {
				b.t.Error("the lock was held while waiting")
			}
			b.now = b.now.Add(wait)
			for len(b.events) > 0 && !b.now.Before(b.start.Add(b.events[0].at)) {
				b.events[0].do(b)
				b.events = b.events[1:]
			}
			if b.now.Sub(b.start) > 30*24*time.Hour {
				b.t.Fatal("the box waited for a month")
			}
			return ctx.Err()
		},
		Log: func(string, ...any) {},
	}
}

func (b *box) progress() Progress {
	var last Progress
	raw, err := os.ReadFile(filepath.Join(b.dir, "progress.json"))
	if err == nil {
		err = json.Unmarshal(raw, &last)
	}
	if err != nil && !os.IsNotExist(err) {
		b.t.Fatal(err)
	}
	return last
}

func (b *box) write(p Progress) {
	if err := b.runner().write(p); err != nil {
		b.t.Fatal(err)
	}
}

func (b *box) run() error { return b.runner().Run(context.Background()) }

func TestNoCableForADayThenACable(t *testing.T) {
	b := newBox(t)
	day := 24 * time.Hour
	b.events = []event{{day, func(b *box) {
		last := b.progress()
		if last.State != "waiting" || last.Reason != NoCable || last.Title != "Waiting for the network" || last.Attempt != 0 {
			t.Errorf("after a day without a cable: %+v", last)
		}
		b.plug()
	}}}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(b.attempts) != "[1]" || b.started < day || b.started > day+15*time.Second {
		t.Fatalf("attempts %v, started %s after the start", b.attempts, b.started)
	}
	if b.progress().State != "complete" {
		t.Fatalf("%+v", b.progress())
	}
	if len(b.asks) != 1 {
		t.Fatalf("the release server was asked %d times", len(b.asks))
	}
}

func TestAStartWithACableSaysNothingAboutWaiting(t *testing.T) {
	b := newBox(t)
	b.links, b.cabled, b.code = "eno1=true", true, "address_unavailable"
	b.events = []event{{4 * time.Second, func(b *box) {
		if last := b.progress(); last.State != "running" || last.Reason != "" {
			t.Errorf("the box said it waits while its network came up: %+v", last)
		}
		b.links, b.code = "eno1=true route=eno1", ""
	}}}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if b.started > 5*time.Second {
		t.Fatalf("started only after %s", b.started)
	}
}

func TestTheCablePulledDuringTheDeployment(t *testing.T) {
	b := newBox(t)
	b.plug()
	b.deploy = func(b *box, attempt int) error {
		if len(b.attempts) == 3 {
			return nil
		}
		b.now = b.now.Add(20 * time.Minute)
		b.pull()
		b.events = append(b.events, event{b.now.Sub(b.start) + 3*time.Hour, func(b *box) {
			if last := b.progress(); last.State != "waiting" || last.Reason != NoCable || last.Attempt != 0 {
				t.Errorf("while the cable was out: %+v", last)
			}
			b.plug()
		}})
		return errors.New("a download failed")
	}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(b.attempts) != "[1 1 1]" {
		t.Fatalf("attempts %v", b.attempts)
	}
}

// The last attempt writes "needs attention" and ends well; a cable pulled then
// is still waited for.
func TestTheCablePulledDuringTheLastAttempt(t *testing.T) {
	b := newBox(t)
	b.plug()
	if err := os.MkdirAll(b.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	b.write(Progress{State: "retrying", Stage: "retrying", Attempt: MaxAttempts - 1})
	b.deploy = func(b *box, attempt int) error {
		if len(b.attempts) == 2 {
			return nil
		}
		b.pull()
		b.events = append(b.events, event{b.now.Sub(b.start) + time.Hour, (*box).plug})
		return errors.New("a download failed")
	}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(b.attempts) != "[8 8]" || b.progress().State != "complete" {
		t.Fatalf("attempts %v, %+v", b.attempts, b.progress())
	}
}

func TestFailuresOfTheBoxStillCount(t *testing.T) {
	b := newBox(t)
	b.plug()
	b.deploy = func(*box, int) error { return errors.New("the disk is full") }
	for start := 1; start <= MaxAttempts; start++ {
		err := b.run()
		if last := start == MaxAttempts; (err == nil) != last {
			t.Fatalf("start %d ended with %v", start, err)
		}
	}
	if fmt.Sprint(b.attempts) != "[1 2 3 4 5 6 7 8]" || b.progress().State != "needs_attention" {
		t.Fatalf("attempts %v, %+v", b.attempts, b.progress())
	}
	// Until Try again nothing runs.
	if err := b.run(); err != nil || len(b.attempts) != MaxAttempts {
		t.Fatal(err, b.attempts)
	}
	// An unusable setting is the box's own fault too.
	b = newBox(t)
	b.code = "broken"
	for start := 1; start <= MaxAttempts; start++ {
		if err := b.run(); (err == nil) != (start == MaxAttempts) {
			t.Fatalf("start %d ended with %v", start, err)
		}
	}
	if last := b.progress(); last.State != "needs_attention" || last.Attempt != MaxAttempts {
		t.Fatalf("%+v", last)
	}
}

func TestADeploymentThatHangsIsStopped(t *testing.T) {
	b := newBox(t)
	b.plug()
	r := b.runner()
	r.Deploy = func(ctx context.Context) error {
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > DeployLimit || time.Until(deadline) < DeployLimit-time.Minute {
			t.Error("an attempt has no limit of four hours")
		}
		return nil
	}
	if err := r.Run(context.Background()); err != nil {
		t.Fatal(err)
	}

	b = newBox(t)
	b.plug()
	r = b.runner()
	r.Limit = 20 * time.Millisecond
	r.Deploy = func(ctx context.Context) error {
		b.write(Progress{State: "running", Stage: "deploying", Percent: 40, Attempt: b.progress().Attempt + 1})
		<-ctx.Done()
		return ctx.Err()
	}
	if err := r.Run(context.Background()); err == nil {
		t.Error("a deployment that hangs ended well")
	}
	if last := b.progress(); last.State != "retrying" || last.Attempt != 1 || !strings.Contains(last.Detail, "during deploying") {
		t.Errorf("after the hang: %+v", last)
	}
}

// Turning the box off is no failure, whatever it was doing, and also when the
// program it ran is gone a moment before the step hears of it.
func TestARestartCountsNoAttempt(t *testing.T) {
	for _, during := range []string{"confirm", "network", "choose", "image"} {
		b := newBox(t)
		b.plug()
		for range MaxAttempts + 1 {
			ctx, cancel := context.WithCancel(context.Background())
			cut := func(at string) error {
				if at != during {
					return nil
				}
				time.AfterFunc(5*time.Millisecond, cancel)
				return errors.New("signal: terminated")
			}
			r := b.runner()
			r.Confirm = func(context.Context) error { return cut("confirm") }
			network := r.Network
			r.Network = func(ctx context.Context) error { return errors.Join(cut("network"), network(ctx)) }
			r.Choose = func(context.Context) error { return cut("choose") }
			r.Image = func(context.Context, func(string, int)) (bool, error) { return false, cut("image") }
			if err := r.Run(ctx); !errors.Is(err, context.Canceled) {
				t.Fatalf("%s: %v", during, err)
			}
			cancel()
		}
		if last := b.progress(); last.Attempt != 0 || last.State != "running" {
			t.Errorf("%s: %+v", during, last)
		}
	}
}

// Once the cable is back the screens stop asking for it, also while the
// release server takes its time.
func TestTheCableIsNotAskedForOnceItIsIn(t *testing.T) {
	b := newBox(t)
	b.events = []event{{time.Hour, func(b *box) { b.plug() }}}
	r := b.runner()
	seen := false
	r.Choose = func(context.Context) error {
		seen = true
		if last := b.progress(); last.State != "running" || last.Title != "" || last.Attempt != 0 {
			t.Errorf("while the release is looked up: %+v", last)
		}
		if Deploying(b.dir) {
			t.Error("looking up the release counts as setting up")
		}
		return nil
	}
	if err := r.Run(context.Background()); err != nil || !seen {
		t.Fatal(err, seen)
	}
}

func TestEveryReasonHasItsSentence(t *testing.T) {
	for _, test := range []struct {
		code        string
		wifi, radio bool
		chosen      bool
		reason      string
		title, says string
	}{
		{code: "link_down", reason: NoCable, title: "Waiting for the network", says: "Plug in a network cable. Setup goes on by itself."},
		{code: "link_down", radio: true, reason: NoCable, title: "Waiting for the network", says: "Plug in a network cable, or press N to choose a Wi-Fi."},
		{code: "link_down", chosen: true, reason: NoCable, title: "Waiting for the network", says: "Plug the network cable into the chosen port, or press N to choose another port."},
		{code: "link_down", chosen: true, radio: true, reason: NoCable, title: "Waiting for the network", says: "or press N to choose another port or a Wi-Fi."},
		{code: "no_adapter", radio: true, reason: NoCable, title: "Waiting for the network", says: "Plug in a network cable, or press N to choose a Wi-Fi."},
		{code: "address_unavailable", reason: NoAddress, title: "Waiting for the network", says: "gets no address"},
		{code: "address_unavailable", wifi: true, radio: true, reason: NoAddress, title: "Waiting for the network", says: "The Wi-Fi gives the box no address."},
		{code: "wifi_failed", wifi: true, radio: true, reason: WiFi, title: "Waiting for the Wi-Fi", says: "can't join the Wi-Fi"},
		{code: "link_down", wifi: true, radio: true, reason: WiFi, title: "Waiting for the Wi-Fi", says: "can't join the Wi-Fi"},
		{code: "route_unavailable", reason: NoInternet, title: "No internet", says: "The box is connected at 192.168.1.20 but can't reach the internet. It goes on by itself."},
		{code: "dns_unavailable", reason: NoInternet, title: "No internet", says: "It goes on by itself."},
		{code: "clock_unusable", reason: Clock, title: "The clock is wrong", says: "The box's clock says 2 January 2027."},
		{code: "source_unavailable", reason: ReleaseServer, title: "Waiting for the release server", says: "asks again by itself"},
		{code: "source_invalid", reason: ReleaseServer, title: "Waiting for the release server", says: "asks again by itself"},
	} {
		b := newBox(t)
		b.code, b.wifi, b.radio, b.cabled, b.links = test.code, test.wifi, test.radio, true, "eno1=true"
		b.chosen = test.chosen
		b.events = []event{{time.Hour, func(b *box) {
			last := b.progress()
			if last.State != "waiting" || last.Reason != test.reason || last.Title != test.title || !strings.Contains(last.Detail, test.says) {
				t.Errorf("%s (Wi-Fi %t, radio %t): %+v", test.code, test.wifi, test.radio, last)
			}
			if !test.radio && strings.Contains(last.Detail, "Wi-Fi") {
				t.Errorf("%s: Wi-Fi offered on a box without it: %s", test.code, last.Detail)
			}
			b.plug()
		}}}
		if err := b.run(); err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(b.attempts) != "[1]" {
			t.Fatalf("%s: attempts %v", test.code, b.attempts)
		}
	}
}

func TestTheReleaseServerIsAskedAtItsPace(t *testing.T) {
	gaps := func(b *box, least time.Duration) {
		t.Helper()
		if len(b.asks) < 3 {
			t.Fatalf("asked only at %v", b.asks)
		}
		for i := 1; i < len(b.asks); i++ {
			if gap := b.asks[i] - b.asks[i-1]; gap < least {
				t.Fatalf("asked again after %s (%v)", gap, b.asks)
			}
		}
	}
	// No answer, with a cable that comes and goes.
	b := newBox(t)
	b.plug()
	b.code = "source_unavailable"
	for i := range 50 {
		b.events = append(b.events, event{time.Duration(40+7*i) * time.Second, func(b *box) { b.links = fmt.Sprint("eno1=true ", i) }})
	}
	b.events = append(b.events, event{10 * time.Minute, (*box).plug})
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	gaps(b, askEvery)
	// Too many requests, a newer installer and one too old: much slower.
	for _, wait := range []*Wait{{Reason: ReleaseServer, Slower: true, Detail: "busy"}, {Reason: NewerInstaller, Detail: "newer"}, {Reason: OldInstaller, Detail: "old"}} {
		b := newBox(t)
		b.plug()
		b.choose = wait
		b.events = []event{{time.Hour, func(b *box) {
			if last := b.progress(); last.State != "waiting" || last.Reason != wait.Reason || last.Detail != wait.Detail {
				t.Errorf("%+v", last)
			}
			b.choose = nil
		}}}
		if err := b.run(); err != nil {
			t.Fatal(err)
		}
		gaps(b, askEverySlower)
	}
}

// Pulling the cable while the release server is waited for is said at once.
func TestTheCablePulledWhileAskingTheServer(t *testing.T) {
	b := newBox(t)
	b.plug()
	b.choose = &Wait{Reason: ReleaseServer, Slower: true, Detail: "busy"}
	b.events = []event{
		{time.Minute, (*box).pull},
		{time.Minute + 5*time.Second, func(b *box) {
			if last := b.progress(); last.Reason != NoCable {
				t.Errorf("%+v", last)
			}
			b.choose = nil
			b.plug()
		}},
	}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
}

func TestANetworkChangeAtTheBoxIsWaitedFor(t *testing.T) {
	b := newBox(t)
	looks := 0
	b.events = []event{
		{time.Minute, func(b *box) { b.change = true; looks = len(b.looks) }},
		{10 * time.Minute, func(b *box) {
			if len(b.looks) != looks {
				t.Error("the network was looked at during a change")
			}
			b.change = false
			b.plug()
		}},
	}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	// The console holds the lock for its change.
	b = newBox(t)
	b.plug()
	if err := os.MkdirAll(b.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := os.OpenFile(filepath.Join(b.dir, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	b.lockBusy = true
	b.events = []event{{5 * time.Minute, func(b *box) {
		if len(b.looks) != 0 {
			t.Error("the box looked at the network while the console had the lock")
		}
		b.lockBusy = false
		lock.Close()
	}}}
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if b.started < 5*time.Minute || b.started > 5*time.Minute+2*time.Second {
		t.Fatalf("started after %s", b.started)
	}
}

func TestTheNewImage(t *testing.T) {
	b := newBox(t)
	b.plug()
	b.restart = true
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if last := b.progress(); len(b.attempts) != 0 || last.Stage != "system_restart" || last.State != "running" {
		t.Fatalf("%v %+v", b.attempts, last)
	}
	// Started again, it is over and the first attempt is still the first.
	b.restart = false
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(b.attempts) != "[1]" {
		t.Fatal(b.attempts)
	}
	// One that did not start stops at once and stays so until Try again.
	b = newBox(t)
	b.plug()
	b.image = fmt.Errorf("image: %w", &Stop{Title: "The new version did not start", Detail: "Three times."})
	if err := b.run(); err != nil {
		t.Fatal(err)
	}
	if last := b.progress(); last.State != "needs_attention" || last.Attempt != MaxAttempts || last.Detail != "Three times." || last.Title == "" {
		t.Fatalf("%+v", last)
	}
	b.image = nil
	if err := b.run(); err != nil || len(b.attempts) != 0 {
		t.Fatal(err, b.attempts)
	}
	// The release server went away in the middle of the download.
	b = newBox(t)
	b.plug()
	b.image = &Wait{Reason: ReleaseServer, Detail: "no answer"}
	b.events = []event{{time.Hour, func(b *box) { b.image = nil }}}
	if err := b.run(); err != nil || fmt.Sprint(b.attempts) != "[1]" {
		t.Fatal(err, b.attempts)
	}
}

func TestAFinishedBoxDoesNothing(t *testing.T) {
	b := newBox(t)
	if err := os.MkdirAll(b.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(b.dir, "complete"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := b.run(); err != nil || len(b.looks) != 0 {
		t.Fatal(err, b.looks)
	}
}
