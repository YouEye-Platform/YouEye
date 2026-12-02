package installer

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// On the live ISO the installer runs from the USB stick: its program, the
// kiosk browser and systemd's own shutdown read pages from the stick's
// squashfs. Once the stick is pulled, `systemctl poweroff` hangs. So when the
// live launcher sets livePowerOffEnv, the installer makes itself independent of
// the stick and turns the machine off itself:
//   - at start it locks its memory (mlockall), so its own code never has to be
//     read from the stick again;
//   - turning off is sync plus the power-off system call, with no other
//     program and no file read;
//   - it watches the stick's block device and turns the machine off as soon as
//     the stick is removed while no installation is writing (before one
//     starts, or after it has finished or failed).
//
// The live system holds nothing persistent (the target drive is unmounted at
// the end of the installation), so skipping systemd's clean shutdown loses
// nothing.

const (
	livePowerOffEnv = "YOUEYE_INSTALLER_LIVE_POWER_OFF"
	liveMediumMount = "/run/live/medium"
	// liveSyncTimeout bounds the sync before power-off: the target drive is
	// already unmounted, so a sync that takes longer is stuck, not working.
	liveSyncTimeout = 30 * time.Second
)

type liveSession struct {
	log         io.Writer
	lockMemory  func() error
	powerOff    func() error
	mountinfo   string
	sysDevBlock string
	interval    time.Duration

	busy    atomic.Bool // an installation is writing to the drive
	offOnce sync.Once
}

// newLiveSession returns nil unless the live launcher asked for direct power-off.
func newLiveSession(log io.Writer) *liveSession {
	if os.Getenv(livePowerOffEnv) != "1" {
		return nil
	}
	return &liveSession{
		log: log, lockMemory: liveLockMemory, powerOff: livePowerOffSystem,
		mountinfo: "/proc/self/mountinfo", sysDevBlock: "/sys/dev/block", interval: 500 * time.Millisecond,
	}
}

// start locks the installer's memory and starts watching the stick. It never
// fails the installer: without it, turning off still works while the stick is in.
func (l *liveSession) start() {
	if l == nil {
		return
	}
	if err := l.lockMemory(); err != nil {
		fmt.Fprintf(l.log, "YouEye installer: could not lock the installer in memory (%v); keep the USB stick in until the machine is off.\n", err)
	}
	device, err := liveMediumDevice(l.mountinfo)
	if err == nil && !l.mediumPresent(device) {
		err = fmt.Errorf("its device %s is not there", device)
	}
	if err != nil {
		fmt.Fprintf(l.log, "YouEye installer: not watching the USB stick: %v\n", err)
		return
	}
	go l.watch(device)
}

func (l *liveSession) setBusy(busy bool) {
	if l != nil {
		l.busy.Store(busy)
	}
}

// watch turns the machine off when the medium's block device goes away (or its
// size drops to zero, as a card reader's does) while no installation is writing.
// A removal during an installation only ends the watch: the installation fails,
// its error stays on the screen, and Enter turns the machine off.
func (l *liveSession) watch(device string) {
	for {
		time.Sleep(l.interval)
		if l.mediumPresent(device) {
			continue
		}
		if l.busy.Load() {
			fmt.Fprintln(l.log, "YouEye installer: the USB stick was removed during the installation.")
			return
		}
		l.turnOff("the USB stick was removed")
		return
	}
}

func (l *liveSession) mediumPresent(device string) bool {
	raw, err := os.ReadFile(filepath.Join(l.sysDevBlock, device, "size"))
	if err != nil {
		return false
	}
	sectors, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	return err == nil && sectors > 0
}

// turnOff powers the machine off, logging the reason when there is one. It
// returns only when that failed; the launcher then tries systemd and finally
// the kernel's SysRq power-off.
func (l *liveSession) turnOff(reason string) {
	if l == nil {
		return
	}
	l.offOnce.Do(func() {
		if reason != "" {
			fmt.Fprintf(l.log, "YouEye installer: %s; turning the machine off.\n", reason)
		}
		if err := l.powerOff(); err != nil {
			fmt.Fprintf(l.log, "YouEye installer: could not turn the machine off: %v\n", err)
		}
	})
}

// liveMediumDevice returns the major:minor of the block device mounted at
// /run/live/medium (the stick, or a CD drive), read from mountinfo.
func liveMediumDevice(mountinfo string) (string, error) {
	raw, err := os.ReadFile(mountinfo)
	if err != nil {
		return "", err
	}
	device := ""
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || unescapeMountinfo(fields[4]) != liveMediumMount {
			continue
		}
		major, minor, ok := strings.Cut(fields[2], ":")
		if !ok || major == "0" || !allDigits(major) || !allDigits(minor) {
			continue
		}
		device = fields[2] // the last mount at that point is the visible one
	}
	if device == "" {
		return "", fmt.Errorf("no block device is mounted at %s", liveMediumMount)
	}
	return device, nil
}

func allDigits(value string) bool {
	if value == "" {
		return false
	}
	for _, r := range value {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// unescapeMountinfo undoes mountinfo's octal escapes (\040 for a space).
func unescapeMountinfo(value string) string {
	if !strings.Contains(value, `\`) {
		return value
	}
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] == '\\' && i+3 < len(value) {
			if code, err := strconv.ParseUint(value[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(code))
				i += 3
				continue
			}
		}
		out.WriteByte(value[i])
	}
	return out.String()
}
