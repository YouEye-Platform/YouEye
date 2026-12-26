package installer

import (
	"fmt"
	"os"
	"syscall"
	"time"
	"unsafe"

	tea "github.com/charmbracelet/bubbletea"
)

// The box's own screen (tty1) turns off after some minutes without a key, or at
// once on S, and back on with any key. The console does it itself rather than
// the kernel's blank timer: it knows it blanked, so it can swallow the key that
// wakes the screen, keep the screen on while it matters (installing, needs
// attention, an owner reset code), and never blank while another VT is shown.
// The shut lid of a laptop turns it off whatever it shows (lidCheck).

// consoleScreenOffDefault is the setting's value when the console-access record
// has none (or one this console does not know).
const consoleScreenOffDefault = 10

// consoleScreenOffChoices are the minutes the setting allows; 0 means never.
var consoleScreenOffChoices = map[int]bool{0: true, 1: true, 5: true, 10: true, 30: true, 60: true}

// consoleScreenPoll is how often the console looks at the visible VT while
// the screen is off: a switch to another VT turns it back on.
const consoleScreenPoll = 500 * time.Millisecond

// consoleScreen is the kernel side, behind an interface so the model is tested
// without a VT.
type consoleScreen interface {
	// Blank turns the screen off until Unblank (keys do not wake it): a VESA
	// powerdown, so a monitor on a GPU driver sleeps.
	Blank() error
	Unblank() error
	// Blanked says whether the kernel has the screen off now.
	Blanked() (bool, error)
	// ActiveVT is the VT shown now (1 for tty1).
	ActiveVT() (int, error)
}

// Linux console ioctls (linux/tiocl.h, linux/vt.h).
const (
	ioctlTIOCLINUX       = 0x541C
	ioctlVTGetState      = 0x5603
	tioclUnblankScreen   = 4
	tioclSetVESABlank    = 10
	tioclBlankScreen     = 14
	tioclBlankedScreen   = 15
	vesaBlankModePowerDn = 3
)

// vtScreen drives the screen through a VT's file descriptor.
type vtScreen struct{ fd uintptr }

func (s vtScreen) tioclinux(argument []byte) (uintptr, error) {
	value, _, errno := syscall.Syscall(syscall.SYS_IOCTL, s.fd, ioctlTIOCLINUX, uintptr(unsafe.Pointer(&argument[0])))
	if errno != 0 {
		return 0, errno
	}
	return value, nil
}

func (s vtScreen) Blank() error {
	// Mode 3 (powerdown) with no VESA off interval: the blank itself is a
	// powerdown, DPMS off on a DRM framebuffer, black on a firmware one.
	if _, err := s.tioclinux([]byte{tioclSetVESABlank, vesaBlankModePowerDn}); err != nil {
		return fmt.Errorf("set the screen's power-down mode: %w", err)
	}
	if _, err := s.tioclinux([]byte{tioclBlankScreen}); err != nil {
		return fmt.Errorf("turn the screen off: %w", err)
	}
	return nil
}

func (s vtScreen) Unblank() error {
	if _, err := s.tioclinux([]byte{tioclUnblankScreen}); err != nil {
		return fmt.Errorf("turn the screen on: %w", err)
	}
	return nil
}

func (s vtScreen) Blanked() (bool, error) {
	value, err := s.tioclinux([]byte{tioclBlankedScreen})
	return value != 0, err
}

func (s vtScreen) ActiveVT() (int, error) {
	var state struct{ active, signal, state uint16 }
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, s.fd, ioctlVTGetState, uintptr(unsafe.Pointer(&state))); errno != 0 {
		return 0, errno
	}
	return int(state.active), nil
}

// openConsoleScreen opens the physical console's screen: tty1, where the
// status console runs (its own stdin), else /dev/tty1 (support, over SSH).
func openConsoleScreen() (consoleScreen, func(), error) {
	if _, ok := stdinVT(); ok {
		return vtScreen{fd: os.Stdin.Fd()}, func() {}, nil
	}
	file, err := os.OpenFile("/dev/tty1", os.O_RDONLY|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, func() {}, err
	}
	return vtScreen{fd: file.Fd()}, func() { file.Close() }, nil
}

// stdinVT is the VT number of stdin when it is a virtual console (tty1..63).
func stdinVT() (int, bool) {
	var stat syscall.Stat_t
	if err := syscall.Fstat(int(os.Stdin.Fd()), &stat); err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFCHR {
		return 0, false
	}
	major, minor := (stat.Rdev>>8)&0xfff, (stat.Rdev&0xff)|((stat.Rdev>>12)&0xfff00)
	if major != 4 || minor < 1 || minor > 63 {
		return 0, false
	}
	return int(minor), true
}

// PrintConsoleScreenState prints "on" or "off": whether the kernel has the
// box's screen off now (youeye-installer console --screen-state).
func PrintConsoleScreenState() error {
	screen, done, err := openConsoleScreen()
	if err != nil {
		return err
	}
	defer done()
	blanked, err := screen.Blanked()
	if err != nil {
		return err
	}
	if blanked {
		fmt.Println("off")
	} else {
		fmt.Println("on")
	}
	return nil
}

// consoleScreenOffAfter is the record's screen_off_after_minutes as minutes:
// absent or a value this console does not know is the default.
func consoleScreenOffAfter(value *int) int {
	if value == nil || !consoleScreenOffChoices[*value] {
		return consoleScreenOffDefault
	}
	return *value
}

// screenMayTurnOff says whether the off timer may run now: once setup is
// finished, with nothing the person at the box must see, while this console's
// VT is the one shown.
func (model applianceConsoleModel) screenMayTurnOff() bool {
	snapshot := model.snapshot
	return model.kind == "physical" && model.screen != nil && consoleReady(snapshot) && snapshot.OwnerResetCode == "" &&
		!model.running && !snapshot.NetworkChangeWaiting() && model.activeVT == model.ownVT
}

// consoleReady is the "Ready" state: setup is finished, nothing needs attention.
func consoleReady(snapshot applianceConsoleSnapshot) bool {
	return snapshot.Complete && !snapshot.InSetup() && !consoleNeedsAttention(snapshot)
}

// screenTick runs only while the screen is off: it notices a switch to another VT soon.
// It carries the blank it belongs to, so turning the screen off and on quickly
// never leaves two polls running.
type screenTick struct{ blank int }

func consoleScreenTick(blank int) tea.Cmd {
	return tea.Tick(consoleScreenPoll, func(time.Time) tea.Msg { return screenTick{blank: blank} })
}

// screenOff turns the screen off (when it is not already).
func (model applianceConsoleModel) screenOff() (applianceConsoleModel, tea.Cmd) {
	if model.screen == nil || model.blanked {
		return model, nil
	}
	if err := model.screen.Blank(); err != nil {
		model.err = safeConsoleText(err.Error(), 160)
		return model, nil
	}
	model.blanked = true
	model.blanks++
	return model, consoleScreenTick(model.blanks)
}

// screenOn turns the screen back on and restarts the off timer.
func (model applianceConsoleModel) screenOn() applianceConsoleModel {
	model.idleSince = model.clock()
	if model.screen == nil || !model.blanked {
		return model
	}
	if err := model.screen.Unblank(); err != nil {
		model.err = safeConsoleText(err.Error(), 160)
	}
	model.blanked = false
	return model
}

// lidCheck keeps the screen off while a laptop is shut, and turns it on when the
// lid is opened or an outside monitor comes. decided: the screen's other rules
// do not count now.
func (model applianceConsoleModel) lidCheck() (_ applianceConsoleModel, command tea.Cmd, decided bool) {
	if model.lid == nil || !model.lid(model.blanked) {
		if !model.lidDark {
			return model, nil, false
		}
		model.lidDark = false
		return model.screenOn(), nil, true
	}
	model.lidDark = true
	if model.blanked {
		// Something else may have turned it back on.
		off, err := model.screen.Blanked()
		model.blanked = off || err != nil
	}
	model, command = model.screenOff()
	return model, command, true
}

// screenCheck runs on every tick: the visible VT, the off timer, and a screen
// turned off that must come back (another VT shown, something to see).
func (model applianceConsoleModel) screenCheck(previous applianceConsoleSnapshot) (applianceConsoleModel, tea.Cmd) {
	if model.screen == nil {
		return model, nil
	}
	if vt, err := model.screen.ActiveVT(); err == nil {
		model.activeVT = vt
	}
	if model, command, decided := model.lidCheck(); decided {
		return model, command
	}
	now := model.clock()
	if model.blanked {
		if off, err := model.screen.Blanked(); err == nil && !off {
			// Something else turned the screen back on (the kernel, another
			// program): the next key is an ordinary key again.
			model.blanked = false
			model.idleSince = now
			return model, nil
		}
		attention := (model.snapshot.OwnerResetCode != "" && previous.OwnerResetCode == "") ||
			(!consoleNeedsAttention(previous) && consoleNeedsAttention(model.snapshot)) ||
			(!previous.NetworkChangeWaiting() && model.snapshot.NetworkChangeWaiting()) ||
			(!previous.InSetup() && model.snapshot.InSetup())
		if model.activeVT != model.ownVT || attention {
			return model.screenOn(), nil
		}
		return model, nil
	}
	if !model.screenMayTurnOff() {
		model.idleSince = now
		return model, nil
	}
	minutes := model.snapshot.ScreenOffAfter
	if minutes > 0 && now.Sub(model.idleSince) >= time.Duration(minutes)*time.Minute {
		return model.screenOff()
	}
	return model, nil
}

func consoleNeedsAttention(snapshot applianceConsoleSnapshot) bool {
	return snapshot.Stage == "needs_attention" || snapshot.NetworkPhase == "needs_attention" || snapshot.Attention != ""
}

func (model applianceConsoleModel) clock() time.Time {
	if model.now != nil {
		return model.now()
	}
	return time.Now()
}
