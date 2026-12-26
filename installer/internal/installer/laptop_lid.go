package installer

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// laptopLid reads the lid of a laptop that is used as the box, straight from its
// switch: the kernel keeps its state, so nothing has to have been listening.
type laptopLid struct {
	devices, classes, connectors string
	switches                     func(fd int) (uint64, error)
	now                          func() time.Time
	open                         []int
	searched                     time.Time
	// monitor: an outside monitor was there last; asleep: when the screen was
	// last off since then.
	monitor bool
	asleep  time.Time
}

const (
	// laptopLidSearch is how often a box without a lid looks for one: its
	// driver may load after this program has started.
	laptopLidSearch = 2 * time.Second
	// laptopLidWake is how long a monitor has to show itself again once the
	// screen is turned on.
	laptopLidWake = 10 * time.Second
	switchLid     = 1 << 0     // SW_LID (linux/input-event-codes.h)
	ioctlEVIOCGSW = 0x8008451b // EVIOCGSW(8) (linux/input.h)
)

func newLaptopLid() *laptopLid {
	return &laptopLid{devices: "/dev/input", classes: "/sys/class/input", connectors: "/sys/class/drm", switches: inputSwitches, now: time.Now}
}

// inputSwitches is the state of an input device's switches, a bit each.
func inputSwitches(fd int) (uint64, error) {
	var state uint64
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), ioctlEVIOCGSW, uintptr(unsafe.Pointer(&state))); errno != 0 {
		return 0, errno
	}
	return state, nil
}

// dark says whether the lid is shut and no outside monitor is connected: a shut
// laptop with a monitor is a box like any other, and so is one whose lid can't
// be read. off: the screen is turned off. Some monitors read as unplugged while
// they sleep, so one that was there when the screen went off still counts: a
// key must be able to wake it.
func (lid *laptopLid) dark(off bool) bool {
	shut := lid.shut()
	if len(lid.open) == 0 {
		return false
	}
	now := lid.now()
	switch {
	case lid.outsideMonitor():
		lid.monitor, lid.asleep = true, time.Time{}
	case lid.monitor && off:
		lid.asleep = now
	case lid.monitor && now.Sub(lid.asleep) >= laptopLidWake:
		lid.monitor = false
	}
	return shut && !lid.monitor
}

func (lid *laptopLid) shut() bool {
	if len(lid.open) == 0 && (lid.searched.IsZero() || lid.now().Sub(lid.searched) >= laptopLidSearch) {
		lid.searched = lid.now()
		lid.find()
	}
	shut := false
	for _, fd := range lid.open {
		state, err := lid.switches(fd)
		if err != nil {
			// It went away: look for it again.
			lid.close()
			return false
		}
		shut = shut || state&switchLid != 0
	}
	return shut
}

// find opens the input devices that have a lid switch.
func (lid *laptopLid) find() {
	capabilities, _ := filepath.Glob(filepath.Join(lid.classes, "event*", "device", "capabilities", "sw"))
	for _, path := range capabilities {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		// Words of the bit mask in hex, the lowest last.
		words := strings.Fields(string(raw))
		if len(words) == 0 {
			continue
		}
		if low, err := strconv.ParseUint(words[len(words)-1], 16, 64); err != nil || low&switchLid == 0 {
			continue
		}
		event := strings.SplitN(strings.TrimPrefix(path, lid.classes+"/"), "/", 2)[0]
		if fd, err := unix.Open(filepath.Join(lid.devices, event), unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0); err == nil {
			lid.open = append(lid.open, fd)
		}
	}
}

func (lid *laptopLid) close() {
	for _, fd := range lid.open {
		_ = unix.Close(fd)
	}
	lid.open = nil
}

// outsideMonitor says whether a monitor is plugged in: anything connected that
// is not the laptop's own panel (eDP, LVDS, DSI) or a virtual one. A box whose
// graphics has no driver can't tell, and may be showing its picture on one.
func (lid *laptopLid) outsideMonitor() bool {
	states, _ := filepath.Glob(filepath.Join(lid.connectors, "card*-*", "status"))
	if len(states) == 0 {
		return true
	}
	for _, path := range states {
		_, connector, _ := strings.Cut(filepath.Base(filepath.Dir(path)), "-")
		kind, _, _ := strings.Cut(connector, "-")
		switch kind {
		case "VGA", "DVI", "HDMI", "DP", "TV":
			if raw, err := os.ReadFile(path); err == nil && strings.TrimSpace(string(raw)) == "connected" {
				return true
			}
		}
	}
	return false
}
