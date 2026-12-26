package installer

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"runtime/debug"
	"sync"
	"syscall"
	"time"

	"github.com/charmbracelet/x/term"
	"github.com/muesli/cancelreader"
	"golang.org/x/sys/unix"

	"github.com/youeye-platform/YouEye/installer/internal/boxscreen"
	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/eye"
	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/fb"
)

// The box's own screen, drawn: the eye while the box starts, then the server's
// logo and address, or what the person at the box has to do. It paints on the
// framebuffer over tty1, which stays an ordinary text console with its cursor
// hidden, so Ctrl+Alt+F2 works whatever this program does. What it shows, its
// keys and when it turns off follow the text console's own rules
// (applianceConsoleModel); the text console takes over when this one can't run.

// ErrBoxScreenText asks for the text console instead (exit status 3): the box's
// screen can't be painted on, or the record says text.
var ErrBoxScreenText = errors.New("the box's screen shows text")

var errConsoleLost = errors.New("the box's terminal was taken away")

const (
	// boxScreenFrame is the shortest time between two pictures of the eye:
	// under 30 a second.
	boxScreenFrame = 36 * time.Millisecond
	// boxScreenCheck is how often it looks whether its picture is still there.
	boxScreenCheck = 250 * time.Millisecond
	// boxScreenNoAddress ends the eye on a box without a network.
	boxScreenNoAddress = time.Minute
	// boxScreenNoDashboard is how long a dashboard may be away before the
	// screen says so.
	boxScreenNoDashboard = 10 * time.Minute
	// boxScreenNoFramebuffer is how long it tries a framebuffer that fails, and
	// how long it looks often for one that is not there.
	boxScreenNoFramebuffer = 30 * time.Second
	boxScreenNotice        = 20 * time.Second
	openNoWait             = syscall.O_NONBLOCK

	consoleHideCursor = "\x1b[?25l"
	consoleClear      = "\x1b[0m\x1b[2J\x1b[H"
	consoleShowCursor = "\x1b[?25h"

	boxScreenOffline = "No network. Check the cable or the Wi-Fi."
)

// boxDisplay is the framebuffer (fb.Display), behind an interface for tests.
type boxDisplay interface {
	Size() (image.Point, error)
	Show(*image.RGBA) error
	Update(image.Rectangle) error
	Check() (resized, repainted bool, err error)
}

// boxState is one reading of the box.
type boxState struct {
	snapshot applianceConsoleSnapshot
	logo     image.Image
	// stopped: the system gave up starting.
	stopped bool
}

// boxScreen decides and paints; its loop (RunBoxScreen) brings it what happened.
type boxScreen struct {
	console applianceConsoleModel
	display boxDisplay
	painter *boxscreen.Painter
	// clearText empties the console's own text under the picture.
	clearText func()

	started time.Time
	read    bool // the box's state was read
	logo    image.Image
	// main: the eye is gone, for good.
	main bool
	// When the box last had an address, and when the dashboard last answered
	// or was not expected to.
	addressed, answered time.Time
	// earlyFailure: the last network check failed, and the page that says so
	// waits: the box may still be getting its address.
	earlyFailure bool
	// seen: the dashboard has answered since the start; online: the box has
	// had an address since then.
	seen, online bool

	picture *image.RGBA
	eye     *eye.Drawing
	eyeAt   image.Rectangle
	page    boxscreen.Page
	// painted: the picture was on the screen at the last look.
	painted bool
	checked time.Time
	// Since when there is no framebuffer, and since when the one there fails.
	missing, lost time.Time
	notice        string
	noticeUntil   time.Time
	plain         bool // it needs nobody's attention
	told          int
	// drew: a whole page was drawn, which takes several times its size.
	drew bool

	// network is the page behind N while it is open; openNetwork starts what it
	// talks to. typed makes keys of what the terminal sends to it.
	network     *networkPage
	openNetwork networkOpener
	typed       boxKeys
}

// The steps of a start, in the journal once each: a slow start or a late
// screen can be read there.
var boxScreenSteps = []struct {
	text    string
	reached func(*boxScreen) bool
}{
	{"The eye is on the screen.", func(screen *boxScreen) bool { return screen.painted }},
	{"The dashboard answers.", func(screen *boxScreen) bool { return screen.seen }},
	{"The screen shows the main page.", func(screen *boxScreen) bool { return screen.main && screen.painted && screen.eye == nil }},
}

// news returns the steps reached since the last call.
func (screen *boxScreen) news() (news []string) {
	for index, step := range boxScreenSteps {
		if screen.told&(1<<index) == 0 && step.reached(screen) {
			screen.told |= 1 << index
			news = append(news, step.text)
		}
	}
	return news
}

func newBoxScreen(display boxDisplay, painter *boxscreen.Painter, screen consoleScreen, ownVT int, now func() time.Time) *boxScreen {
	at := now()
	// Like the text console's: a program that stopped while the screen was off
	// must not leave it off.
	_ = screen.Unblank()
	return &boxScreen{
		console: applianceConsoleModel{kind: "physical", screen: screen, ownVT: ownVT, activeVT: ownVT, now: now, idleSince: at},
		display: display, painter: painter, clearText: func() {}, started: at, addressed: at, answered: at,
	}
}

// state takes a new reading of the box.
func (screen *boxScreen) state(state boxState) {
	now := screen.console.clock()
	previous := screen.console.snapshot
	snapshot := state.snapshot
	if !snapshot.Complete || snapshot.InSetup() || snapshot.AtWork {
		// No dashboard yet, or one that an update or a restore may stop.
		screen.answered = now
	}
	switch {
	case state.stopped:
		snapshot.Attention = consoleStartStopped
	case now.Sub(screen.answered) >= boxScreenNoDashboard:
		snapshot.Attention = consoleDashboardDown
	}
	// That check may be days old, and at a start the address takes a few
	// seconds.
	screen.earlyFailure = snapshot.Complete && !snapshot.InSetup() && snapshot.NetworkPhase == "needs_attention" &&
		snapshot.IPv4Address == "" && !snapshot.NetworkChangeWaiting() && !screen.online && now.Sub(screen.started) < boxScreenNoAddress
	if screen.earlyFailure {
		snapshot.NetworkPhase = "starting"
	}
	screen.console.snapshot, screen.logo, screen.read = snapshot, state.logo, true
	if screen.seen || snapshot.OwnerResetCode != "" || snapshot.NetworkChangeWaiting() || !consoleReady(snapshot) {
		screen.main = true
	}
	screen.look(previous)
	screen.closeClaimedNetwork()
}

// answer takes the result of asking the dashboard.
func (screen *boxScreen) answer(answered bool) {
	if !answered {
		return
	}
	screen.answered, screen.seen = screen.console.clock(), true
	screen.main = screen.main || screen.read
}

// key handles what was typed and returns the program it asks for.
func (screen *boxScreen) key(key string) consoleAction {
	if screen.console.running || screen.console.lidDark {
		return consoleNothing
	}
	if screen.network != nil {
		return screen.pressNetwork(screen.typed.read(key, screen.console.clock()))
	}
	if !screen.main {
		screen.main = true
		screen.console.idleSince = screen.console.clock()
		return consoleNothing
	}
	off := screen.console.blanked
	console, action, _ := screen.console.pressed(key)
	screen.console = console
	if off {
		screen.painted = false
	}
	if console.err != "" {
		screen.tell(console.err)
		screen.console.err = ""
	}
	if action != consoleNothing {
		// The drawn page first; the terminal only when it has to.
		screen.console.running = false
		screen.typed = boxKeys{}
		screen.network = openNetworkPage(action == consoleNetworkWithPassword, screen.openNetwork, screen.console.clock())
	}
	return screen.leftNetwork()
}

// closeClaimedNetwork closes a page that was opened before the box got its
// administrator: N asks for a password now. A change that was started before
// may still be kept or undone there.
func (screen *boxScreen) closeClaimedNetwork() {
	if page := screen.network; page != nil && !page.protected && !page.closed && !page.changing() &&
		screen.console.networkSetup() != consoleNetworkFree {
		screen.closeNetwork(page.problem)
	}
}

func (screen *boxScreen) pressNetwork(keys []boxKey) consoleAction {
	for _, key := range keys {
		screen.closeClaimedNetwork()
		if screen.network == nil || screen.network.closed {
			break
		}
		screen.network.press(key, screen.console.clock())
	}
	return screen.leftNetwork()
}

// heard takes news of what the network page talks to.
func (screen *boxScreen) heard(news networkNews) consoleAction {
	if screen.network == nil {
		return consoleNothing
	}
	screen.network.hear(news, screen.console.clock())
	screen.closeClaimedNetwork()
	return screen.leftNetwork()
}

// networkTime does what the network page has due by the clock.
func (screen *boxScreen) networkTime() consoleAction {
	if screen.network == nil {
		return consoleNothing
	}
	now := screen.console.clock()
	action := screen.pressNetwork(screen.typed.late(now))
	if screen.network == nil {
		return action
	}
	screen.network.tick(now)
	return screen.leftNetwork()
}

// leftNetwork goes back to the main page once the network page is over, or
// returns the program with the text prompts.
func (screen *boxScreen) leftNetwork() consoleAction {
	page := screen.network
	if page == nil || !page.closed {
		return consoleNothing
	}
	screen.closeNetwork(page.notice)
	screen.plain = page.done
	if !page.terminal {
		return consoleNothing
	}
	action := screen.console.networkSetup()
	screen.console.running = action != consoleNothing
	return action
}

func (screen *boxScreen) closeNetwork(notice string) {
	screen.network.close("")
	screen.network, screen.console.idleSince = nil, screen.console.clock()
	if notice != "" {
		screen.tell(notice)
	}
}

func (screen *boxScreen) tell(notice string) {
	screen.notice, screen.noticeUntil, screen.plain = notice, screen.console.clock().Add(boxScreenNotice), false
}

// finished is called when the network setup has given the terminal back.
func (screen *boxScreen) finished(err error) {
	screen.console.running = false
	screen.console.idleSince = screen.console.clock()
	screen.painted = false
	if err != nil {
		screen.tell(networkPageUnfinish)
	}
}

// look applies the off timer and the wake rules, shared with the text console.
func (screen *boxScreen) look(previous applianceConsoleSnapshot) {
	off := screen.console.blanked
	if !screen.main || screen.network != nil {
		// While the box starts or someone sets the network up, only a shut lid
		// turns it off.
		if vt, err := screen.console.screen.ActiveVT(); err == nil {
			screen.console.activeVT = vt
		}
		screen.console, _, _ = screen.console.lidCheck()
		screen.console.idleSince = screen.console.clock()
	} else {
		screen.console, _ = screen.console.screenCheck(previous)
	}
	if off && !screen.console.blanked {
		screen.painted = false
	}
	if screen.console.err != "" {
		screen.tell(screen.console.err)
		screen.console.err = ""
	}
}

// tick paints what has to be painted now and returns how long nothing else
// has to be. An error means that this box needs the text console.
func (screen *boxScreen) tick() (time.Duration, error) {
	if screen.console.running {
		return boxScreenCheck, nil
	}
	now := screen.console.clock()
	if screen.console.snapshot.IPv4Address != "" {
		screen.addressed, screen.online = now, true
	}
	if !screen.main && screen.read && now.Sub(screen.addressed) >= boxScreenNoAddress {
		screen.main = true
	}
	previous := screen.console.snapshot
	if screen.earlyFailure && now.Sub(screen.started) >= boxScreenNoAddress {
		screen.earlyFailure, screen.console.snapshot.NetworkPhase = false, "needs_attention"
	}
	screen.look(previous)
	if screen.console.blanked || screen.console.activeVT != screen.console.ownVT {
		// Another console is shown, or nothing: painting would spoil it.
		screen.painted = false
		screen.missing, screen.lost = time.Time{}, time.Time{}
		return boxScreenCheck, nil
	}
	if err := screen.paint(now); err != nil {
		screen.painted = false
		if fb.Missing(err) {
			// Between two drivers, or no monitor: a GPU driver makes the
			// framebuffer only once one is plugged in, and text needs it too.
			screen.lost = time.Time{}
			if screen.missing.IsZero() {
				screen.missing = now
			}
			if now.Sub(screen.missing) >= boxScreenNoFramebuffer {
				return time.Second, nil
			}
			return 100 * time.Millisecond, nil
		}
		if screen.lost.IsZero() {
			screen.lost = now
		}
		if now.Sub(screen.lost) >= boxScreenNoFramebuffer {
			return 0, fmt.Errorf("%w: %w", ErrBoxScreenText, err)
		}
		return 100 * time.Millisecond, nil
	}
	screen.missing, screen.lost = time.Time{}, time.Time{}
	switch {
	case !screen.main:
		return eyeRests(now.Sub(screen.started)), nil
	case screen.network != nil && screen.typed.waiting():
		return boxKeyLate / 2, nil
	}
	return boxScreenCheck, nil
}

// eyeRests is how long the eye keeps its present pose, up to the next look.
func eyeRests(elapsed time.Duration) time.Duration {
	pose := eye.At(elapsed)
	for wait := boxScreenFrame; wait < boxScreenCheck; wait += boxScreenFrame {
		if eye.At(elapsed+wait) != pose {
			return wait
		}
	}
	return boxScreenCheck
}

func (screen *boxScreen) paint(now time.Time) error {
	if screen.main && screen.eye != nil {
		// The eye is over: the whole picture changes.
		screen.eye, screen.picture, screen.painted = nil, nil, false
		screen.clearText()
	}
	if screen.picture == nil {
		return screen.draw(now)
	}
	if !screen.painted || now.Sub(screen.checked) >= boxScreenCheck {
		screen.checked = now
		resized, repainted, err := screen.display.Check()
		if err != nil {
			return err
		}
		if resized {
			return screen.draw(now)
		}
		if !screen.painted && !repainted {
			// It may have come back in part.
			if err := screen.display.Show(screen.picture); err != nil {
				return err
			}
		}
		screen.painted = true
	}
	if !screen.main {
		area := screen.eye.Move(eye.At(now.Sub(screen.started)))
		if area.Empty() {
			return nil
		}
		where := area.Add(screen.eyeAt.Min)
		draw.Draw(screen.picture, where, screen.eye.Picture(), area.Min, draw.Src)
		return screen.display.Update(where)
	}
	page := screen.compose(now)
	if reflect.DeepEqual(page, screen.page) {
		return nil
	}
	next := screen.painter.Draw(page, screen.picture.Rect.Dx(), screen.picture.Rect.Dy())
	screen.drew = true
	area := changedArea(screen.picture, next)
	draw.Draw(screen.picture, area, next, area.Min, draw.Src)
	screen.page = page
	return screen.display.Update(area)
}

func (screen *boxScreen) compose(now time.Time) boxscreen.Page {
	if screen.network != nil {
		return screen.network.page(boxPage(screen.console.snapshot, nil, false, "", now).Version, now)
	}
	notice := screen.notice
	if !now.Before(screen.noticeUntil) {
		notice = ""
	}
	page := boxPage(screen.console.snapshot, screen.logo, screen.console.networkSetup() != consoleNothing, notice, now)
	page.Plain = notice != "" && page.Note == notice && screen.plain
	if page.Note == boxScreenOffline && !screen.online && now.Sub(screen.started) < boxScreenNoAddress {
		// A key ended the eye early: the network is only starting.
		page.Note = ""
	}
	return page
}

// draw makes the whole picture for the screen's present size and shows it.
func (screen *boxScreen) draw(now time.Time) error {
	size, err := screen.display.Size()
	if err != nil {
		return err
	}
	if screen.main {
		screen.page = screen.compose(now)
		screen.picture = screen.painter.Draw(screen.page, size.X, size.Y)
		screen.drew = true
	} else {
		screen.drawEye(size, eye.At(now.Sub(screen.started)))
	}
	if err := screen.display.Show(screen.picture); err != nil {
		return err
	}
	screen.painted, screen.checked = true, now
	return nil
}

func (screen *boxScreen) drawEye(size image.Point, pose eye.Pose) {
	screen.eyeAt = eye.Square(size.X, size.Y)
	if screen.eye == nil || screen.eye.Picture().Rect.Size() != screen.eyeAt.Size() {
		screen.eye = eye.New(screen.eyeAt.Dx())
	}
	screen.eye.Move(pose)
	screen.picture = fb.Canvas(size.X, size.Y, eye.Black)
	draw.Draw(screen.picture, screen.eyeAt, screen.eye.Picture(), image.Point{}, draw.Src)
}

// leave puts the resting eye on the screen before the program stops: a restart
// of the box shows it until the machine is off, and a start begins with it.
func (screen *boxScreen) leave() {
	if screen.console.running || screen.console.lidDark {
		return
	}
	if screen.console.blanked {
		screen.console = screen.console.screenOn()
	}
	if vt, err := screen.console.screen.ActiveVT(); err != nil || vt != screen.console.ownVT {
		return
	}
	size, err := screen.display.Size()
	if err != nil {
		return
	}
	screen.clearText()
	screen.drawEye(size, eye.Rest)
	_ = screen.display.Show(screen.picture)
}

// changedArea is the smallest part that holds every pixel that differs.
func changedArea(before, after *image.RGBA) image.Rectangle {
	var area image.Rectangle
	width := before.Rect.Dx()
	for y := 0; y < before.Rect.Dy(); y++ {
		old, new := before.Pix[y*before.Stride:][:width*4], after.Pix[y*after.Stride:][:width*4]
		if string(old) == string(new) {
			continue
		}
		first, last := 0, width-1
		for string(old[first*4:first*4+4]) == string(new[first*4:first*4+4]) {
			first++
		}
		for string(old[last*4:last*4+4]) == string(new[last*4:last*4+4]) {
			last--
		}
		area = area.Union(image.Rect(first, y, last+1, y+1))
	}
	return area
}

// dashboardAnswers asks the box's own dashboard over loopback, by its own name:
// the way a browser reaches it, but without the network.
func dashboardAnswers(ctx context.Context, address, domain string) bool {
	if domain == "" {
		return false
	}
	client := http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "tcp", address)
			},
			// Only whether it answers counts; nothing is sent and nothing read.
			TLSClientConfig: &tls.Config{ServerName: domain, InsecureSkipVerify: true}, // #nosec G402 -- loopback, only the status is used
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+domain+"/api/health", nil)
	if err != nil {
		return false
	}
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	response.Body.Close()
	return response.StatusCode < 500
}

// textScreenChosen says whether the record asks for the text console.
func textScreenChosen() bool {
	var record consoleScreenRecord
	readConsoleJSON(filepath.Join(consoleStateRoot(), "bootstrap/console-access.json"), func(raw []byte) {
		if json.Unmarshal(raw, &record) != nil || record.Schema != consoleAccessSchema {
			record = consoleScreenRecord{}
		}
	})
	return record.TextScreen
}

// startStopped says whether the system gave up starting.
func startStopped(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "systemctl", "is-active", "--quiet", "emergency.target").Run() == nil
}

// boxWatch is what the two readers and the loop share.
type boxWatch struct {
	mu       sync.Mutex
	domain   string
	starting bool // the eye is shown: ask often
	answers  bool
}

func (watch *boxWatch) set(change func(*boxWatch)) {
	watch.mu.Lock()
	defer watch.mu.Unlock()
	change(watch)
}

func (watch *boxWatch) get() (domain string, starting, answers bool) {
	watch.mu.Lock()
	defer watch.mu.Unlock()
	return watch.domain, watch.starting, watch.answers
}

// handOver hands a value to the loop unless the program is stopping.
func handOver[T any](ctx context.Context, to chan<- T, value T) bool {
	select {
	case to <- value:
		return true
	case <-ctx.Done():
		return false
	}
}

// consoleKeys reads the terminal in raw mode until stop, which leaves the
// terminal as it was and no byte taken from the program that reads it next.
type consoleKeys struct {
	pressed chan string
	// lost gets the error that ended the reading, when nobody asked it to end.
	lost chan error
	stop func()
}

func readConsoleKeys(ctx context.Context) (consoleKeys, error) {
	before, err := term.MakeRaw(os.Stdin.Fd())
	if err != nil {
		return consoleKeys{}, fmt.Errorf("prepare the box's screen: %w", err)
	}
	typedLines(before)
	reader, err := cancelreader.NewReader(os.Stdin)
	if err != nil {
		_ = term.Restore(os.Stdin.Fd(), before)
		return consoleKeys{}, fmt.Errorf("read the keyboard: %w", err)
	}
	keys := followConsoleKeys(ctx, reader)
	letGo := keys.stop
	keys.stop = sync.OnceFunc(func() {
		letGo()
		_ = reader.Close()
		_ = term.Restore(os.Stdin.Fd(), before)
	})
	return keys, nil
}

// typedLines makes the settings that the network setup gets those of a normal
// terminal: a program that was killed here has left its raw ones behind, and a
// password line would never end.
func typedLines(state *term.State) {
	state.Iflag |= unix.BRKINT | unix.ICRNL | unix.IXON
	state.Oflag |= unix.OPOST | unix.ONLCR
	state.Lflag |= unix.ISIG | unix.ICANON | unix.IEXTEN | unix.ECHO | unix.ECHOE | unix.ECHOK
}

// followConsoleKeys hands on what is typed until stop. An error is a lost
// terminal only while nobody has asked it to stop.
func followConsoleKeys(ctx context.Context, reader cancelreader.CancelReader) consoleKeys {
	ctx, cancel := context.WithCancel(ctx)
	keys := consoleKeys{pressed: make(chan string), lost: make(chan error, 1)}
	done := make(chan struct{})
	go func() {
		defer close(done)
		buffer := make([]byte, 64)
		for {
			count, err := reader.Read(buffer)
			if count > 0 && !handOver(ctx, keys.pressed, string(buffer[:count])) {
				return
			}
			if err != nil {
				if ctx.Err() == nil {
					keys.lost <- err
				}
				return
			}
		}
	}()
	keys.stop = func() {
		cancel()
		reader.Cancel()
		<-done
	}
	return keys
}

// RunBoxScreen is `youeye-installer screen`, the program on the box's tty1.
func RunBoxScreen(opts CLIOptions) error {
	if opts.ScreenSave != "" {
		return saveBoxScreen(opts.ScreenSave)
	}
	ownVT, ok := stdinVT()
	if !ok {
		return errors.New("this command draws the box's own screen and runs there by itself (youeye-screen.service)")
	}
	if textScreenChosen() {
		return fmt.Errorf("%w: chosen with youeye console screen --text on", ErrBoxScreenText)
	}
	painter, err := boxscreen.NewPainter()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer stop()
	caughtByTheSetup()
	// The terminal was taken away: a new start gets it back.
	hangup := make(chan os.Signal, 1)
	signal.Notify(hangup, syscall.SIGHUP)

	// The eye first: nothing below may hold it up.
	fmt.Print(consoleHideCursor)
	screen := newBoxScreen(fb.NewDisplay(), painter, vtScreen{fd: os.Stdin.Fd()}, ownVT, time.Now)
	screen.clearText = func() { fmt.Print(consoleHideCursor + consoleClear) }
	screen.console.lid = newLaptopLid().dark
	wait, err := screen.tick()
	if err != nil {
		return err
	}
	log := func() {
		for _, text := range screen.news() {
			fmt.Fprintln(os.Stderr, text)
		}
	}
	log()
	keys, err := readConsoleKeys(ctx)
	if err != nil {
		return err
	}
	defer func() { keys.stop() }()

	watch := &boxWatch{starting: true}
	states, answers, reread := make(chan boxState), make(chan bool), make(chan struct{}, 1)
	go func() {
		logo := &serverLogo{folder: serverLogoFolder}
		var stopped bool
		var asked time.Time
		for {
			state := boxState{snapshot: readApplianceConsoleSnapshot(), logo: logo.read()}
			if _, _, answered := watch.get(); answered {
				stopped = false
			} else if time.Since(asked) >= 10*time.Second {
				stopped, asked = startStopped(ctx), time.Now()
			}
			state.stopped = stopped
			watch.set(func(watch *boxWatch) { watch.domain = state.snapshot.Domain })
			if !handOver(ctx, states, state) {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-reread:
			case <-time.After(2 * time.Second):
			}
		}
	}()
	go func() {
		for {
			domain, _, _ := watch.get()
			answered := dashboardAnswers(ctx, "127.0.0.1:443", domain)
			watch.set(func(watch *boxWatch) { watch.answers = answered })
			if !handOver(ctx, answers, answered) {
				return
			}
			pause := 10 * time.Second
			if _, starting, _ := watch.get(); starting {
				pause = time.Second
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(pause):
			}
		}
	}()

	// The box's memory is for its apps: give back what a page took to draw.
	debug.SetGCPercent(25)
	var freed time.Time
	finished := make(chan error, 1)
	heard := make(chan networkNews)
	screen.openNetwork = func(password []byte) (networkLink, error) {
		return startNetworkProgram(ctx, heard, password)
	}
	inTerminal := func(action consoleAction) {
		if action != consoleNothing {
			keys.stop()
			fmt.Print(consoleClear + consoleShowCursor)
			go func() { finished <- runConsoleNetwork(action) }()
		}
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			screen.leave()
			return nil
		case <-hangup:
			return errConsoleLost
		case err := <-keys.lost:
			return fmt.Errorf("%w: %w", errConsoleLost, err)
		case key := <-keys.pressed:
			inTerminal(screen.key(key))
		case news := <-heard:
			inTerminal(screen.heard(news))
		case state := <-states:
			screen.state(state)
		case answered := <-answers:
			screen.answer(answered)
		case err := <-finished:
			again, err := readConsoleKeysAfter(ctx, err, screen)
			if err != nil {
				return err
			}
			keys = again
			select {
			case reread <- struct{}{}:
			default:
			}
		case <-timer.C:
		}
		inTerminal(screen.networkTime())
		if wait, err = screen.tick(); err != nil {
			return err
		}
		log()
		if screen.drew && time.Since(freed) >= 10*time.Second {
			debug.FreeOSMemory()
			screen.drew, freed = false, time.Now()
		}
		watch.set(func(watch *boxWatch) { watch.starting = !screen.main })
		timer.Reset(wait)
	}
}

// caughtByTheSetup keeps Ctrl+C and Ctrl+\ in the network setup or at its
// password prompt from ending this program too: the terminal sends them to
// both. Caught and dropped, not ignored: the setup would inherit that.
func caughtByTheSetup() {
	signal.Notify(make(chan os.Signal, 1), syscall.SIGINT, syscall.SIGQUIT)
}

// readConsoleKeysAfter takes the terminal back from the network setup.
func readConsoleKeysAfter(ctx context.Context, result error, screen *boxScreen) (consoleKeys, error) {
	screen.clearText()
	screen.finished(result)
	return readConsoleKeys(ctx)
}

func runConsoleNetwork(action consoleAction) error {
	var command *exec.Cmd
	if action == consoleNetworkWithPassword {
		authenticated, err := applianceConsoleAuthenticatedCommand("network")
		if err != nil {
			return err
		}
		command = authenticated
	} else {
		executable, err := os.Executable()
		if err != nil {
			executable = "/usr/local/bin/youeye-installer"
		}
		command = exec.Command(executable, "network")
	}
	command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stdout
	return command.Run()
}

// saveBoxScreen writes what is on the screen now as a PNG, for support and
// tests. Only root can read the screen, and only root the file: an owner reset
// code may be on it.
func saveBoxScreen(path string) error {
	frame, err := fb.Open(fb.Device)
	if err != nil {
		return err
	}
	picture, err := frame.Read()
	frame.Close()
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	return errors.Join(encodePicture(file, picture), file.Close())
}

func encodePicture(to io.Writer, picture image.Image) error {
	return (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(to, picture)
}
