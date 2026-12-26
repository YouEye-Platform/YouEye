package installer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/charmbracelet/x/term"
	"github.com/muesli/cancelreader"
	"golang.org/x/sys/unix"

	"github.com/youeye-platform/YouEye/installer/internal/boxscreen"
	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/eye"
	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/fb"
)

// fakeDisplay is a screen in memory: it keeps what a monitor would show.
type fakeDisplay struct {
	size    image.Point
	name    string // the framebuffer that is there; "" for none
	broken  error  // what the one there answers
	painted string // the one the picture was painted on
	shown   *image.RGBA
	picture *image.RGBA
	shows   int
	updates []image.Rectangle
	checks  int
}

var errNoScreen = fmt.Errorf("open the framebuffer: %w", os.ErrNotExist)

func (display *fakeDisplay) Size() (image.Point, error) {
	if display.broken != nil {
		return image.Point{}, display.broken
	}
	if display.name == "" {
		return image.Point{}, errNoScreen
	}
	return display.size, nil
}

func (display *fakeDisplay) Show(picture *image.RGBA) error {
	if display.broken != nil {
		return display.broken
	}
	if display.name == "" {
		return errNoScreen
	}
	display.shows++
	display.picture, display.painted = picture, display.name
	display.shown = image.NewRGBA(picture.Rect)
	copy(display.shown.Pix, picture.Pix)
	return nil
}

func (display *fakeDisplay) Update(area image.Rectangle) error {
	if display.name == "" {
		return errNoScreen
	}
	if area.Empty() {
		return nil
	}
	display.updates = append(display.updates, area)
	for y := area.Min.Y; y < area.Max.Y; y++ {
		from := display.picture.PixOffset(area.Min.X, y)
		copy(display.shown.Pix[from:from+area.Dx()*4], display.picture.Pix[from:])
	}
	return nil
}

func (display *fakeDisplay) Check() (bool, bool, error) {
	display.checks++
	if display.broken != nil {
		return false, false, display.broken
	}
	if display.name == "" {
		return false, false, errNoScreen
	}
	if display.picture == nil || display.picture.Rect.Size() != display.size {
		return true, false, nil
	}
	if display.painted == display.name && bytes.Equal(display.shown.Pix, display.picture.Pix) {
		return false, false, nil
	}
	return false, true, display.Show(display.picture)
}

// spoil is another program painting over the screen.
func (display *fakeDisplay) spoil() {
	for index := range display.shown.Pix {
		display.shown.Pix[index] = 0
	}
}

func (display *fakeDisplay) intact(t *testing.T) {
	t.Helper()
	if !bytes.Equal(display.shown.Pix, display.picture.Pix) {
		t.Fatal("the screen doesn't show the program's picture")
	}
}

type boxScreenTest struct {
	*testing.T
	screen  *boxScreen
	display *fakeDisplay
	console *fakeScreen
	clock   *fakeClock
}

func startBoxScreen(t *testing.T) *boxScreenTest {
	t.Helper()
	painter, err := boxscreen.NewPainter()
	if err != nil {
		t.Fatal(err)
	}
	test := &boxScreenTest{T: t, display: &fakeDisplay{size: image.Pt(800, 600), name: "first"}, console: &fakeScreen{vt: 1, blanked: true},
		clock: &fakeClock{now: time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)}}
	test.screen = newBoxScreen(test.display, painter, test.console, 1, test.clock.Now)
	if test.console.blanked {
		t.Fatal("a start must turn the screen on")
	}
	return test
}

func (test *boxScreenTest) tick() time.Duration {
	test.Helper()
	wait, err := test.screen.tick()
	if err != nil {
		test.Fatal(err)
	}
	if wait < boxScreenFrame || wait > boxScreenCheck && (wait != time.Second || test.display.name != "") {
		test.Fatalf("the next look is in %v", wait)
	}
	return wait
}

// pass lets time go by the way the program's loop does.
func (test *boxScreenTest) pass(duration time.Duration) {
	test.Helper()
	for end := test.clock.now.Add(duration); test.clock.now.Before(end); {
		wait := test.tick()
		if left := end.Sub(test.clock.now); wait > left {
			wait = left
		}
		test.clock.now = test.clock.now.Add(wait)
	}
	test.tick()
}

func (test *boxScreenTest) state(snapshot applianceConsoleSnapshot) {
	test.Helper()
	test.screen.state(boxState{snapshot: snapshot})
	test.tick()
}

// shows says whether the screen has the main page (true) or the eye on black.
func (test *boxScreenTest) showsMain() bool {
	test.Helper()
	test.display.intact(test.T)
	return test.display.shown.RGBAAt(2, 2) != eye.Black
}

func boxReady() applianceConsoleSnapshot {
	snapshot := readySnapshot(10)
	snapshot.Domain, snapshot.SiteName, snapshot.Release = "box.example.test", "The Millers", "0.12.0"
	return snapshot
}

// (1) The eye is there at once, resting, then moves; only its own square is
// painted, only when it changed and at most 30 times a second.
func TestBoxScreenShowsTheEyeFromTheStart(t *testing.T) {
	test := startBoxScreen(t)
	test.tick()
	square := eye.Square(800, 600)
	still := eye.New(square.Dx())
	for y := 0; y < 600; y++ {
		for x := 0; x < 800; x++ {
			want := eye.Black
			if at := image.Pt(x, y); at.In(square) {
				at = at.Sub(square.Min)
				want = still.Picture().RGBAAt(at.X, at.Y)
			}
			if have := test.display.shown.RGBAAt(x, y); have != want {
				t.Fatalf("pixel %d,%d of the first picture is %v, want %v", x, y, have, want)
			}
		}
	}
	test.pass(500 * time.Millisecond)
	if len(test.display.updates) != 0 {
		t.Fatalf("the resting eye was painted again: %v", test.display.updates)
	}
	test.state(boxReady())
	test.pass(5*eye.Loop - 500*time.Millisecond)
	if test.display.shows != 1 {
		t.Fatalf("%d full pictures, want the first one only", test.display.shows)
	}
	if count := len(test.display.updates); count < 100 || count > int(5*eye.Loop.Seconds()*30) {
		t.Fatalf("%d pictures in %v", count, 5*eye.Loop)
	}
	for _, area := range test.display.updates {
		if !area.In(square) {
			t.Fatalf("%v is outside the eye's square %v", area, square)
		}
	}
	if test.showsMain() {
		t.Fatal("a slow start must keep the eye")
	}
}

// (1) A framebuffer that was replaced or painted over is repainted in 250 ms.
func TestBoxScreenRepaintsAfterAnotherDriverOrProgram(t *testing.T) {
	for _, main := range []bool{false, true} {
		test := startBoxScreen(t)
		test.state(boxReady())
		if main {
			test.screen.key("x")
		}
		test.pass(time.Second)
		test.display.spoil()
		test.pass(boxScreenCheck)
		test.display.intact(t)

		test.display.name = "second"
		test.pass(boxScreenCheck)
		test.display.intact(t)
		if test.display.painted != "second" {
			t.Fatal("the new framebuffer has no picture")
		}

		test.display.name, test.display.size = "third", image.Pt(1024, 768)
		test.pass(boxScreenCheck)
		if test.showsMain() != main || test.display.shown.Rect.Size() != image.Pt(1024, 768) {
			t.Fatalf("main %v: the picture is %v after the screen got another size", main, test.display.shown.Rect)
		}
		if !main {
			square := eye.Square(1024, 768)
			if test.display.shown.RGBAAt(square.Min.X+square.Dx()/2, square.Min.Y+4) != eye.Mint {
				t.Fatal("the eye is not in the middle of the new screen")
			}
		}
	}
}

// (2) What ends the eye, and what doesn't.
func TestBoxScreenLeavesTheEye(t *testing.T) {
	with := func(change func(*applianceConsoleSnapshot)) applianceConsoleSnapshot {
		snapshot := boxReady()
		change(&snapshot)
		return snapshot
	}
	for name, snapshot := range map[string]applianceConsoleSnapshot{
		"installing":              with(func(s *applianceConsoleSnapshot) { s.Complete = false }),
		"unclaimed":               with(func(s *applianceConsoleSnapshot) { s.ConsoleUnclaimed = true }),
		"setup not finished":      with(func(s *applianceConsoleSnapshot) { s.SetupUnfinished = true }),
		"network needs attention": with(func(s *applianceConsoleSnapshot) { s.NetworkPhase = "needs_attention" }),
		"reset code":              with(func(s *applianceConsoleSnapshot) { s.OwnerResetCode = "ABCDE-FGHJK" }),
		"network change": with(func(s *applianceConsoleSnapshot) {
			s.NetworkChangeKeepBy = time.Date(2026, 12, 23, 10, 5, 0, 0, time.UTC)
		}),
	} {
		test := startBoxScreen(t)
		test.tick()
		test.state(snapshot)
		if !test.showsMain() {
			t.Errorf("%s: the eye is still shown", name)
		}
	}

	test := startBoxScreen(t)
	test.state(boxReady())
	test.pass(5 * time.Minute)
	test.screen.answer(false)
	test.pass(time.Second)
	if test.showsMain() {
		t.Fatal("the eye ended although the dashboard didn't answer")
	}
	test.screen.answer(true)
	test.tick()
	if !test.showsMain() {
		t.Fatal("the dashboard answers, but the eye is still shown")
	}
	test.screen.answer(false)
	test.pass(3 * time.Minute)
	if !test.showsMain() {
		t.Fatal("the eye came back")
	}

	// An answer that arrives before the first reading isn't lost.
	test = startBoxScreen(t)
	test.screen.answer(true)
	test.tick()
	test.state(boxReady())
	if !test.showsMain() {
		t.Fatal("the early answer was lost")
	}

	test = startBoxScreen(t)
	test.tick()
	test.screen.key("n")
	test.tick()
	if !test.showsMain() || test.screen.console.running {
		t.Fatal("a key shows the main screen and does nothing else")
	}

	test = startBoxScreen(t)
	noAddress := with(func(s *applianceConsoleSnapshot) { s.IPv4Address = "" })
	for second := 0; second < 58; second += 2 {
		test.state(noAddress)
		test.pass(2 * time.Second)
	}
	if test.showsMain() {
		t.Fatal("under a minute without an address")
	}
	test.pass(3 * time.Second)
	if !test.showsMain() {
		t.Fatal("a minute without an address")
	}
}

func TestBoxScreenSaysThatTheDashboardIsDown(t *testing.T) {
	test := startBoxScreen(t)
	heading := func() string { return test.screen.compose(test.clock.now).Heading }
	wait := func(snapshot applianceConsoleSnapshot, duration time.Duration) {
		for end := test.clock.now.Add(duration); test.clock.now.Before(end); {
			test.clock.now = test.clock.now.Add(30 * time.Second)
			test.state(snapshot)
		}
	}
	wait(boxReady(), 9*time.Minute)
	if test.showsMain() {
		t.Fatal("too early")
	}
	wait(boxReady(), time.Minute)
	if !test.showsMain() || heading() != "The dashboard does not answer" {
		t.Fatalf("after ten minutes: %q", heading())
	}
	test.screen.answer(true)
	test.state(boxReady())
	if heading() != "" {
		t.Fatalf("the dashboard answers again: %q", heading())
	}
	// An update at work may stop the dashboard for longer.
	updating := boxReady()
	updating.AtWork = true
	wait(updating, 20*time.Minute)
	if heading() != "" {
		t.Fatalf("during an update: %q", heading())
	}
	wait(boxReady(), 9*time.Minute)
	if heading() != "" {
		t.Fatalf("the ten minutes start after the update: %q", heading())
	}
	// Nor is there a dashboard to wait for while the box is set up.
	installing := boxReady()
	installing.Complete = false
	wait(installing, 20*time.Minute)
	if heading() != "http://youeye.local" {
		t.Fatalf("while installing: %q", heading())
	}
	// Nor between the first account and the end of setup.
	unfinished := boxReady()
	unfinished.SetupUnfinished = true
	wait(unfinished, 20*time.Minute)
	if heading() != "http://youeye.local" {
		t.Fatalf("setup is not finished: %q", heading())
	}
	wait(boxReady(), 9*time.Minute)
	if heading() != "" {
		t.Fatalf("the ten minutes start after setup: %q", heading())
	}

	test = startBoxScreen(t)
	test.screen.state(boxState{snapshot: boxReady(), stopped: true})
	test.tick()
	if !test.showsMain() || test.screen.compose(test.clock.now).Heading != "The box did not start" {
		t.Fatal("a start that was given up must say so")
	}
}

// (3) The same reading again paints nothing; a change only its own part.
func TestBoxScreenRepaintsOnlyOnAChange(t *testing.T) {
	test := startBoxScreen(t)
	test.screen.answer(true)
	test.state(boxReady())
	test.pass(time.Second)
	shows := test.display.shows
	for index := 0; index < 5; index++ {
		test.pass(2 * time.Second)
		test.state(boxReady())
	}
	if test.display.shows != shows || len(test.display.updates) != 0 {
		t.Fatalf("nothing changed, but it painted: %d %v", test.display.shows-shows, test.display.updates)
	}
	changed := boxReady()
	changed.IPv4Address = ""
	test.state(changed)
	test.pass(boxScreenCheck)
	if test.display.shows != shows || len(test.display.updates) != 1 || test.display.updates[0].Dy() > 500 {
		t.Fatalf("a new line at the bottom: %d full pictures, %v", test.display.shows-shows, test.display.updates)
	}
	test.display.intact(t)

	// The time left of a network change counts down.
	waiting := boxReady()
	waiting.NetworkChangeKeepBy = test.clock.now.Add(5 * time.Minute)
	test.state(waiting)
	first := test.screen.compose(test.clock.now).Note
	test.pass(2 * time.Second)
	if second := test.screen.page.Note; first == second || !strings.Contains(second, "within 4:58") {
		t.Fatalf("%q, then %q", first, second)
	}
}

// (4) Another VT is never painted on; the picture is back on return.
func TestBoxScreenPaintsOnlyItsOwnVT(t *testing.T) {
	for _, main := range []bool{false, true} {
		test := startBoxScreen(t)
		test.state(boxReady())
		if main {
			test.screen.answer(true)
		}
		test.pass(time.Second)
		test.console.vt = 2
		test.display.spoil()
		shows, updates := test.display.shows, len(test.display.updates)
		test.pass(10 * time.Second)
		changed := boxReady()
		changed.IPv4Address = ""
		test.state(changed)
		if test.display.shows != shows || len(test.display.updates) != updates {
			t.Fatal("it painted on another VT")
		}
		test.console.vt = 1
		test.pass(boxScreenCheck)
		if test.showsMain() != main {
			t.Fatal("the picture isn't back")
		}
	}
}

// (5) The keys and the off timer.
func TestBoxScreenKeys(t *testing.T) {
	test := startBoxScreen(t)
	test.screen.answer(true)
	test.state(boxReady())
	if action := test.screen.key("n"); action != consoleNothing || test.screen.console.running {
		t.Fatal("N on a claimed box without a root password")
	}
	protected := boxReady()
	protected.ConsoleRootPassword = true
	test.state(protected)
	// N opens the drawn page; its last choice is the text prompts.
	spine := test.spine()
	test.keys("N")
	test.keys("secret\r")
	spine.root()
	spine.hello(false)
	if action := test.keys("\x1b[A\r"); action != consoleNetworkWithPassword || test.screen.network != nil {
		t.Fatalf("the terminal with a root password: %v", action)
	}
	// The network setup has the terminal: nothing is painted, no key taken.
	test.display.spoil()
	shows := test.display.shows
	test.pass(5 * time.Second)
	if test.display.shows != shows || test.screen.key("s") != consoleNothing || test.console.blanked {
		t.Fatal("it got in the way of the network setup")
	}
	test.screen.finished(errors.New("exit status 1"))
	test.tick()
	test.display.intact(t)
	if note := test.screen.page.Note; !strings.Contains(note, "did not finish") {
		t.Fatalf("a failed setup says nothing: %q", note)
	}
	test.pass(boxScreenNotice)
	if note := test.screen.page.Note; note != "" {
		t.Fatalf("the notice stays: %q", note)
	}

	unclaimed := boxReady()
	unclaimed.ConsoleUnclaimed = true
	test.state(unclaimed)
	test.keys("n")
	spine.hello(false)
	if action := test.keys("\x1b[A\r"); action != consoleNetworkFree {
		t.Fatalf("the terminal before the first admin: %v", action)
	}
	test.screen.finished(nil)
	if test.screen.notice != "" && test.clock.now.Before(test.screen.noticeUntil) {
		t.Fatal("a finished setup needs no notice")
	}

	// S turns it off; the kernel has cleared it by then.
	test.state(boxReady())
	test.screen.key("s")
	test.display.spoil()
	shows = test.display.shows
	test.pass(time.Minute)
	if !test.console.blanked || test.display.shows != shows {
		t.Fatal("S didn't turn the screen off, or it painted while off")
	}
	test.state(protected)
	if action := test.screen.key("n"); action != consoleNothing || test.console.blanked {
		t.Fatal("the key that wakes the screen does nothing else")
	}
	test.tick()
	test.display.intact(t)

	// The setting's ten minutes, then something to see.
	test.pass(10*time.Minute - 2*time.Second)
	if test.console.blanked {
		t.Fatal("off too early")
	}
	test.screen.answer(true)
	test.pass(3 * time.Second)
	if !test.console.blanked {
		t.Fatal("still on after ten minutes")
	}
	test.display.spoil()
	code := boxReady()
	code.OwnerResetCode = "ABCDE-FGHJK"
	test.state(code)
	if test.console.blanked {
		t.Fatal("a reset code must turn the screen on")
	}
	test.display.intact(t)
}

// (5) While the eye is shown the screen never turns off.
func TestBoxScreenStaysOnWhileTheBoxStarts(t *testing.T) {
	test := startBoxScreen(t)
	quick := boxReady()
	quick.ScreenOffAfter = 1
	test.state(quick)
	test.pass(5 * time.Minute)
	if test.console.blanked {
		t.Fatal("the eye was turned off")
	}
	test.screen.answer(true)
	test.pass(50 * time.Second)
	if test.console.blanked {
		t.Fatal("the minute starts when the main screen does")
	}
	test.pass(15 * time.Second)
	if !test.console.blanked {
		t.Fatal("still on")
	}
}

// (6) Stopping leaves the resting eye, unless another VT is shown.
func TestBoxScreenLeavesTheRestingEye(t *testing.T) {
	resting := startBoxScreen(t)
	resting.tick()
	test := startBoxScreen(t)
	test.screen.answer(true)
	test.state(boxReady())
	test.screen.key("s")
	test.screen.leave()
	if test.console.blanked || !bytes.Equal(test.display.shown.Pix, resting.display.shown.Pix) {
		t.Fatal("the resting eye isn't on the screen")
	}
	test = startBoxScreen(t)
	test.pass(1500 * time.Millisecond)
	test.console.vt = 2
	shows := test.display.shows
	test.screen.leave()
	if test.display.shows != shows {
		t.Fatal("it painted on another VT")
	}
}

// (7) --save writes a PNG of the same pixels.
func TestEncodedScreenIsThePicture(t *testing.T) {
	picture := fb.Canvas(30, 20, color.RGBA{1, 2, 3, 0xFF})
	picture.SetRGBA(4, 5, color.RGBA{200, 100, 50, 0xFF})
	var raw bytes.Buffer
	if err := encodePicture(&raw, picture); err != nil {
		t.Fatal(err)
	}
	read, err := png.Decode(&raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, at := range []image.Point{{0, 0}, {4, 5}, {29, 19}} {
		if color.RGBAModel.Convert(read.At(at.X, at.Y)) != picture.RGBAAt(at.X, at.Y) {
			t.Fatalf("pixel %v differs", at)
		}
	}
}

// A box without a monitor has no framebuffer until one is plugged in: hours
// later the picture is there. One that is there and fails means text.
func TestBoxScreenWaitsForAMonitorAndLeavesABrokenOneToText(t *testing.T) {
	test := startBoxScreen(t)
	test.display.name = ""
	test.pass(2 * time.Hour)
	if wait, err := test.screen.tick(); err != nil || wait != time.Second {
		t.Fatalf("without a monitor: look again in %v, %v", wait, err)
	}
	test.display.broken = syscall.EBUSY
	test.pass(29 * time.Second)
	test.display.name, test.display.broken = "late", nil
	test.pass(time.Second)
	test.display.intact(t)

	test.display.broken = syscall.EINVAL
	test.pass(29 * time.Second)
	test.clock.now = test.clock.now.Add(2 * time.Second)
	if _, err := test.screen.tick(); !errors.Is(err, ErrBoxScreenText) {
		t.Fatalf("after 30 s of errors: %v", err)
	}
}

func TestBoxPages(t *testing.T) {
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	logo := image.NewRGBA(image.Rect(0, 0, 20, 10))
	with := func(change func(*applianceConsoleSnapshot)) applianceConsoleSnapshot {
		snapshot := boxReady()
		change(&snapshot)
		return snapshot
	}
	fingerprint := strings.TrimSuffix(strings.Repeat("AB:", 32), ":")
	setUp := func(change func(*applianceConsoleSnapshot)) applianceConsoleSnapshot {
		return with(func(s *applianceConsoleSnapshot) {
			s.Complete, s.ConsoleUnclaimed, s.Domain, s.SiteName, s.CAFingerprint, s.LocalName = false, true, "", "", fingerprint, "youeye-2.local"
			s.Detail = "Installing the dashboard"
			change(s)
		})
	}
	for name, test := range map[string]struct {
		snapshot applianceConsoleSnapshot
		network  bool
		has      []string
		hasNot   []string
		qr       string
		logo     bool
	}{
		"ready": {snapshot: boxReady(), logo: true, has: []string{"https://box.example.test", "Ctrl+Alt+F2", "0.12"}, hasNot: []string{"192.168.1.24", "Ready", "network"}},
		"no network": {snapshot: with(func(s *applianceConsoleSnapshot) {
			s.IPv4Address, s.NetworkChangeKeepBy = "", now.Add(time.Minute)
		}), logo: true, has: []string{"https://box.example.test", "No network. Check the cable or the Wi-Fi."}, hasNot: []string{"Keep"}},
		"network change": {snapshot: with(func(s *applianceConsoleSnapshot) { s.NetworkChangeKeepBy = now.Add(4*time.Minute + 12*time.Second) }), logo: true,
			has: []string{"press Keep in Settings within 4:12"}},
		"network change, with N": {snapshot: with(func(s *applianceConsoleSnapshot) { s.NetworkChangeKeepBy = now.Add(4*time.Minute + 12*time.Second) }), network: true, logo: true,
			has: []string{"press N, or Keep in Settings, within 4:12"}},
		"network change before setup": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.Complete, s.NetworkChangeKeepBy = true, now.Add(4*time.Minute+12*time.Second)
		}), network: true, qr: "http://192.168.1.24", has: []string{"Ready to set up", "press N within 4:12 to keep it"}, hasNot: []string{"Settings"}},
		"network change over": {snapshot: with(func(s *applianceConsoleSnapshot) { s.NetworkChangeKeepBy = now.Add(-time.Minute) }), logo: true, has: []string{"within 0:00"}},
		"installing": {snapshot: setUp(func(*applianceConsoleSnapshot) {}), network: true, qr: "http://192.168.1.24",
			has: []string{"Setting up your server", "Installing the dashboard", "http://youeye-2.local", "or http://192.168.1.24", "network", fingerprint[:47]}, hasNot: []string{"YouEye"}},
		"installing without a network": {snapshot: setUp(func(s *applianceConsoleSnapshot) { s.IPv4Address, s.HasRadio = "", true }), network: true,
			has: []string{"Waiting for the network", "press N to choose a Wi-Fi"}, hasNot: []string{"http://"}},
		"waiting for a cable": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.IPv4Address, s.Waiting, s.Title, s.Detail = "", true, "Waiting for the network", "Plug in a network cable, or press N to choose a Wi-Fi."
		}), network: true, has: []string{"Setting up your server", "Waiting for the network", "Plug in a network cable, or press N to choose a Wi-Fi."}, hasNot: []string{"Needs attention", "http://"}},
		"waiting for the internet": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.Waiting, s.Title, s.Detail = true, "No internet", "The box is connected at 192.168.1.20 but can't reach the internet. It goes on by itself."
		}), network: true, has: []string{"No internet", "It goes on by itself."}, hasNot: []string{"Needs attention"}},
		"stopped with its own words": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.Stage, s.Title, s.Detail = "needs_attention", "This installer is too old", "Download the current installer."
		}), qr: "http://192.168.1.24", has: []string{"Needs attention", "This installer is too old", "Download the current", "press Try again"}, hasNot: []string{"The installation stopped"}},
		"installation stopped": {snapshot: setUp(func(s *applianceConsoleSnapshot) { s.Stage = "needs_attention" }), qr: "http://192.168.1.24",
			has: []string{"Needs attention", "The installation stopped", "http://192.168.1.24 and press Try again"}},
		"ready to set up": {snapshot: setUp(func(s *applianceConsoleSnapshot) { s.Complete = true }), network: true, qr: "http://192.168.1.24",
			has: []string{"Ready to set up", "http://youeye-2.local", fingerprint[48:]}, hasNot: []string{"Installing"}},
		"claimed, setup not finished": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.Complete, s.ConsoleUnclaimed, s.SetupUnfinished, s.Domain, s.SiteName = true, false, true, "box.example.test", "The Millers"
		}), qr: "http://192.168.1.24", has: []string{"Setup is not finished", "http://youeye-2.local", "or http://192.168.1.24", "Scan the code, or open the address, and sign in to go on.", fingerprint[:47], fingerprint[48:]},
			hasNot: []string{"Ready to set up", "https://box.example.test", "The Millers", "network"}},
		"claimed, setup not finished, no network": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.Complete, s.ConsoleUnclaimed, s.SetupUnfinished, s.IPv4Address = true, false, true, ""
		}), has: []string{"Setup is not finished", "Waiting for the network", "Check the cable."}, hasNot: []string{"press N", "http://"}},
		"claimed, setup not finished, network failed": {snapshot: setUp(func(s *applianceConsoleSnapshot) {
			s.Complete, s.ConsoleUnclaimed, s.SetupUnfinished, s.NetworkPhase = true, false, true, "needs_attention"
		}), has: []string{"Setup is not finished", "The network needs attention", "sudo youeye-installer network"}, hasNot: []string{"Press N"}},
		"not claimed, setup not finished": {snapshot: setUp(func(s *applianceConsoleSnapshot) { s.Complete, s.SetupUnfinished = true, true }), network: true, qr: "http://192.168.1.24",
			has: []string{"Ready to set up"}, hasNot: []string{"sign in to go on"}},
		"network needs attention": {snapshot: with(func(s *applianceConsoleSnapshot) {
			s.NetworkPhase, s.NetworkDetail = "needs_attention", "Wi-Fi (Mill) The router did not give Wi-Fi an IPv4 address."
		}), network: true, logo: true, has: []string{"The network needs attention", "Wi-Fi (Mill)", "Press N"}},
		"reset code": {snapshot: with(func(s *applianceConsoleSnapshot) { s.OwnerResetCode, s.NetworkPhase = "ABCDE-FGHJK", "needs_attention" }), logo: true,
			has: []string{"Owner password reset", "ABCDE-FGHJK", "https://192.168.1.24/settings/reset-owner", "24 hours"}},
		"dashboard down": {snapshot: with(func(s *applianceConsoleSnapshot) { s.Attention = consoleDashboardDown }), logo: true,
			has: []string{"Needs attention", "The dashboard does not answer", "sudo youeye status"}},
		"development":  {snapshot: with(func(s *applianceConsoleSnapshot) { s.OverlayArtifact = "devart" }), logo: true, has: []string{"0.12 (development)"}},
		"nothing read": {has: []string{"Waiting for the network"}},
	} {
		page := boxPage(test.snapshot, logo, test.network, "", now)
		text := pageText(page)
		for _, want := range test.has {
			if !strings.Contains(text, want) {
				t.Errorf("%s: %q is missing in %q", name, want, text)
			}
		}
		for _, unwanted := range test.hasNot {
			if strings.Contains(text, unwanted) {
				t.Errorf("%s: %q in %q", name, unwanted, text)
			}
		}
		if page.QR != test.qr || (page.Logo != nil) != test.logo {
			t.Errorf("%s: the code opens %q, logo %v", name, page.QR, page.Logo != nil)
		}
	}
}

func pageText(page boxscreen.Page) string {
	parts := []string{page.Address, page.Note, page.Title, page.Status, page.Heading, page.Version}
	parts = append(append(parts, page.Body...), page.Fingerprint...)
	for _, key := range page.Keys {
		parts = append(parts, key.Key, key.Does)
	}
	return strings.Join(append(parts, page.Name), "\n")
}

// What the screen reads itself: its name from the settings, an update at work,
// the text setting; and no hash or key of the record reaches the page.
func TestBoxScreenReadsTheBox(t *testing.T) {
	root := t.TempDir()
	t.Setenv("YOUEYE_CONSOLE_STATE_ROOT", root)
	t.Setenv("YOUEYE_CONSOLE_RUN_DIR", root+"/run")
	t.Setenv("YOUEYE_CONSOLE_DEVELOPMENT_OVERLAY", root+"/none.json")
	t.Setenv("YOUEYE_CONSOLE_LOCAL_NAME", "")
	settings := filepath.Join(root, "youeye.yaml")
	t.Setenv("YOUEYE_CONSOLE_SETTINGS", settings)
	write := func(name, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, name)), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for text, want := range map[string][2]string{
		"domain: box.example.test\nsite_name: The Millers\n":                             {"box.example.test", "The Millers"},
		"version: 1\ndomain: \"box.example.test\"\nsite_name: 'It''s: ours # really'\n":  {"box.example.test", "It's: ours # really"},
		"domain: box.example.test\nsite_name: \"\\u0414\\u043E\\u043C\"\nsubdomains: [1": {"", ""},
		"domain: [a]\nsite_name: \"\\u0414\\u043E\\u043C\"\n":                            {"", "Дом"},
		"site_name: |\n  Two\n  lines\nother:\n  domain: inner.example\n":                {"", "Twolines"},
		"domain: https://box.example.test/\nsite_name: 7\n":                              {"", "7"},
		"domain: box.example.test\nsite_name: " + strings.Repeat("Ж", 150) + "\n":        {"box.example.test", strings.Repeat("Ж", 100)},
		"": {"", ""},
	} {
		write("youeye.yaml", text)
		if snapshot := readApplianceConsoleSnapshot(); snapshot.Domain != want[0] || snapshot.SiteName != want[1] {
			t.Errorf("%q: %q %q, want %q", text, snapshot.Domain, snapshot.SiteName, want)
		}
	}

	for phase, want := range map[string]bool{"applying": true, "recovering": true, "committed": false, "rolled-back": false, "cancelled": false, "needs-recovery": false} {
		write("core-update/journal.json", `{"phase":"`+phase+`","updated_at":"`+time.Now().UTC().Format(time.RFC3339Nano)+`"}`)
		if have := readApplianceConsoleSnapshot().AtWork; have != want {
			t.Errorf("an update in %s: at work %v", phase, have)
		}
	}
	write("core-update/journal.json", `{"phase":"applying","updated_at":"2026-01-01T00:00:00Z"}`)
	if readApplianceConsoleSnapshot().AtWork {
		t.Error("an update that has written nothing for days is not at work")
	}

	// A backup or a restore holds its lock; looking takes nothing from it.
	backup := filepath.Join(root, ".operation.flock")
	t.Setenv("YOUEYE_CONSOLE_BACKUP_LOCK", backup)
	write(".operation.flock", "")
	atWork := func(want bool) {
		t.Helper()
		if have := readApplianceConsoleSnapshot().AtWork; have != want {
			t.Errorf("at work with the backup's lock: %v, want %v", have, want)
		}
	}
	atWork(false)
	lock, err := os.Open(backup)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	atWork(true)
	_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
	atWork(false)

	hash := "$y$j9T$abcdefghijklmnop$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"
	account := `"root_password_hash":"` + hash + `","claimed":true,"accounts":[{"username":"anna","password_hash":"` + hash + `","ssh_keys":["ssh-ed25519 AAAAC3Nz"],"admin":true}]`
	write("first-deploy/complete", "")
	for text, want := range map[string]bool{
		`{"schema":"youeye.console-access.v1",` + account + `}`:                     false,
		`{"schema":"youeye.console-access.v1","text_screen":true,` + account + `}`:  true,
		`{"schema":"youeye.console-access.v1","text_screen":false,` + account + `}`: false,
		`{"schema":"youeye.console-access.v9","text_screen":true,` + account + `}`:  false,
		`{"schema":"youeye.console-access.v1","text_screen":"yes",` + account + `}`: false,
	} {
		write("bootstrap/console-access.json", text)
		if have := textScreenChosen(); have != want {
			t.Errorf("%s: text %v", text, have)
		}
	}
	write("bootstrap/console-access.json", `{"schema":"youeye.console-access.v1",`+account+`}`)
	snapshot := readApplianceConsoleSnapshot()
	for _, state := range []func(*applianceConsoleSnapshot){func(*applianceConsoleSnapshot) {}, func(s *applianceConsoleSnapshot) { s.Attention = consoleDashboardDown }, func(s *applianceConsoleSnapshot) { s.ConsoleUnclaimed = true }, func(s *applianceConsoleSnapshot) { s.NetworkPhase = "needs_attention" }} {
		state(&snapshot)
		text := pageText(boxPage(snapshot, nil, true, "", time.Now()))
		for _, secret := range []string{"$y$", "ssh-ed25519", "anna"} {
			if strings.Contains(text, secret) {
				t.Errorf("%q is on the page: %q", secret, text)
			}
		}
	}
}

// The logo's folder is written by a container: only a real picture of the
// right size in a real file is taken.
func TestServerLogoTakesOnlyASmallRealPicture(t *testing.T) {
	picture := func(width, height int) []byte {
		var raw bytes.Buffer
		if err := png.Encode(&raw, image.NewRGBA(image.Rect(0, 0, width, height))); err != nil {
			t.Fatal(err)
		}
		return raw.Bytes()
	}
	good := picture(60, 30)
	outside := filepath.Join(t.TempDir(), "outside.png")
	if err := os.WriteFile(outside, good, 0o600); err != nil {
		t.Fatal(err)
	}
	start := func() (string, *serverLogo) {
		folder := t.TempDir()
		if err := os.Mkdir(filepath.Join(folder, "branding"), 0o755); err != nil {
			t.Fatal(err)
		}
		return filepath.Join(folder, serverLogoName), &serverLogo{folder: folder}
	}
	for name, put := range map[string]func(string) error{
		"nothing":  func(string) error { return nil },
		"a link":   func(path string) error { return os.Symlink(outside, path) },
		"a folder": func(path string) error { return os.Mkdir(path, 0o755) },
		"a pipe":   func(path string) error { return syscall.Mkfifo(path, 0o600) },
		"5 MB": func(path string) error {
			return os.WriteFile(path, append(append([]byte(nil), good...), make([]byte, 5<<20)...), 0o600)
		},
		"10000 x 10000": func(path string) error { return os.WriteFile(path, picture(10000, 10000), 0o600) },
		"a cut picture": func(path string) error { return os.WriteFile(path, good[:len(good)/2], 0o600) },
		"no picture":    func(path string) error { return os.WriteFile(path, []byte("<svg/>"), 0o600) },
		"a linked folder": func(path string) error {
			folder := filepath.Dir(path)
			if err := os.Remove(folder); err != nil {
				return err
			}
			elsewhere := t.TempDir()
			if err := os.WriteFile(filepath.Join(elsewhere, "screen-logo.png"), good, 0o600); err != nil {
				return err
			}
			return os.Symlink(elsewhere, folder)
		},
	} {
		path, logo := start()
		if err := put(path); err != nil {
			t.Fatal(err)
		}
		if logo.read() != nil {
			t.Errorf("%s was taken for a logo", name)
		}
	}

	path, logo := start()
	if err := os.WriteFile(path, good, 0o600); err != nil {
		t.Fatal(err)
	}
	first := logo.read()
	if first == nil || first.Bounds().Size() != image.Pt(60, 30) {
		t.Fatalf("a good logo: %v", first)
	}
	if again := logo.read(); again != first {
		t.Fatal("the same file was read again")
	}
	if err := os.WriteFile(path, picture(80, 20), 0o600); err != nil {
		t.Fatal(err)
	}
	if next := logo.read(); next == nil || next.Bounds().Size() != image.Pt(80, 20) {
		t.Fatalf("the new logo: %v", next)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if logo.read() != nil {
		t.Fatal("the removed logo is still shown")
	}
}

func TestDashboardAnswers(t *testing.T) {
	status := http.StatusOK
	asked := ""
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		asked = request.TLS.ServerName + " " + request.Host + request.URL.Path
		if status == http.StatusTemporaryRedirect {
			response.Header().Set("Location", "https://elsewhere.invalid/")
		}
		response.WriteHeader(status)
	}))
	defer server.Close()
	address := server.Listener.Addr().String()
	for code, want := range map[int]bool{200: true, 307: true, 404: true, 500: false, 502: false, 503: false} {
		status = code
		if have := dashboardAnswers(context.Background(), address, "box.example.test"); have != want {
			t.Errorf("%d: %v", code, have)
		}
	}
	if asked != "box.example.test box.example.test/api/health" {
		t.Errorf("it asked %q", asked)
	}
	if dashboardAnswers(context.Background(), address, "") {
		t.Error("a box without a name has no dashboard")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed := listener.Addr().String()
	listener.Close()
	if dashboardAnswers(context.Background(), closed, "box.example.test") {
		t.Error("nobody listens there")
	}
}

func TestScreenCommand(t *testing.T) {
	opts, err := ParseOptions([]string{"screen", "--save", "/tmp/a.png"}, os.Stdin, &bytes.Buffer{})
	if err != nil || opts.ScreenSave != "/tmp/a.png" {
		t.Fatalf("%+v %v", opts, err)
	}
	if mode, err := SelectedInstallerMode(opts); err != nil || mode != InstallerModeScreen {
		t.Fatalf("%v %v", mode, err)
	}
}

// Each step of a start is in the journal once, when it is really on the screen.
func TestBoxScreenTellsItsSteps(t *testing.T) {
	test := startBoxScreen(t)
	expect := func(want string) {
		t.Helper()
		if got := strings.Join(test.screen.news(), " "); got != want {
			t.Fatalf("news %q, want %q", got, want)
		}
	}
	expect("")
	test.tick()
	expect("The eye is on the screen.")
	test.state(boxReady())
	test.pass(time.Second)
	expect("")
	test.screen.answer(true)
	expect("The dashboard answers.")
	test.tick()
	expect("The screen shows the main page.")
	test.pass(time.Second)
	expect("")
}

// A key early in a start: the network is still coming up, which is no fault.
func TestBoxScreenDoesNotBlameTheNetworkEarly(t *testing.T) {
	offline := boxReady()
	offline.IPv4Address = ""
	test := startBoxScreen(t)
	test.state(offline)
	test.screen.key("x")
	test.tick()
	if !test.showsMain() || test.screen.page.Note != "" {
		t.Fatalf("main %v, note %q", test.showsMain(), test.screen.page.Note)
	}
	test.pass(boxScreenNoAddress)
	if test.screen.page.Note != boxScreenOffline {
		t.Fatalf("after a minute: %q", test.screen.page.Note)
	}
	// Once it had an address, a lost one is said at once.
	test = startBoxScreen(t)
	test.state(boxReady())
	test.screen.key("x")
	test.tick()
	test.state(offline)
	if test.screen.page.Note != boxScreenOffline {
		t.Fatalf("lost: %q", test.screen.page.Note)
	}
}

// The network setup takes the keyboard for a while: letting go of it is not a
// lost terminal, which would restart the program under the setup.
func TestConsoleKeysLetGo(t *testing.T) {
	follow := func() (consoleKeys, *os.File) {
		t.Helper()
		from, to, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { from.Close(); to.Close() })
		reader, err := cancelreader.NewReader(from)
		if err != nil {
			t.Fatal(err)
		}
		return followConsoleKeys(t.Context(), reader), to
	}
	keys, to := follow()
	if _, err := to.WriteString("n"); err != nil {
		t.Fatal(err)
	}
	if key := <-keys.pressed; key != "n" {
		t.Fatalf("key %q", key)
	}
	keys.stop()
	select {
	case err := <-keys.lost:
		t.Fatalf("stopped on request, reported as lost: %v", err)
	default:
	}
	keys, to = follow()
	to.Close()
	select {
	case <-keys.lost:
	case <-time.After(5 * time.Second):
		t.Fatal("a terminal that is gone was not reported")
	}
	keys.stop()
}

// Ctrl+C at the network setup's password prompt reaches both programs: it ends
// the setup, never the screen.
func TestCtrlCEndsOnlyTheNetworkSetup(t *testing.T) {
	caughtByTheSetup()
	for _, sent := range []syscall.Signal{syscall.SIGINT, syscall.SIGQUIT} {
		// Not caught, this ends the test itself.
		if err := syscall.Kill(os.Getpid(), sent); err != nil {
			t.Fatal(err)
		}
		err := exec.Command("/bin/sh", "-c", fmt.Sprintf("ulimit -c 0; kill -%d $$; exit 0", sent)).Run()
		var ended *exec.ExitError
		if !errors.As(err, &ended) || ended.Sys().(syscall.WaitStatus).Signal() != sent {
			t.Fatalf("%v does not end the setup: %v", sent, err)
		}
	}
}

// A program that was killed leaves the terminal raw; the setup gets it with
// lines, echo and Ctrl+C all the same.
func TestTheSetupGetsATypedLine(t *testing.T) {
	var state term.State
	typedLines(&state)
	if need := uint32(unix.ICANON | unix.ECHO | unix.ISIG); state.Lflag&need != need || state.Iflag&unix.ICRNL == 0 || state.Oflag&unix.OPOST == 0 {
		t.Fatalf("%+v", state)
	}
}
