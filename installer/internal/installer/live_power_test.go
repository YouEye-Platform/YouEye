package installer

import (
	"bytes"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type livePowerHarness struct {
	session  *liveSession
	device   string
	log      *syncBuffer
	poweredO chan struct{}
	locked   bool
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// newLivePowerHarness: a mountinfo with the stick at /run/live/medium (8:16)
// and a fake /sys/dev/block with that device.
func newLivePowerHarness(t *testing.T) *livePowerHarness {
	t.Helper()
	dir := t.TempDir()
	mountinfo := filepath.Join(dir, "mountinfo")
	if err := os.WriteFile(mountinfo, []byte(strings.Join([]string{
		"22 1 0:21 / /run rw,nosuid,nodev - tmpfs tmpfs rw",
		"30 22 8:16 / /run/live/medium ro,noatime - iso9660 /dev/sdb ro",
		"31 22 7:0 / /run/live/rootfs/filesystem.squashfs ro - squashfs /dev/loop0 ro",
		"",
	}, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	sys := filepath.Join(dir, "sys")
	if err := os.MkdirAll(filepath.Join(sys, "8:16"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sys, "8:16", "size"), []byte("3221225\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := &livePowerHarness{device: filepath.Join(sys, "8:16"), log: &syncBuffer{}, poweredO: make(chan struct{}, 4)}
	h.session = &liveSession{
		log:        h.log,
		lockMemory: func() error { h.locked = true; return nil },
		powerOff: func() error {
			h.poweredO <- struct{}{}
			return nil
		},
		mountinfo: mountinfo, sysDevBlock: sys, interval: 10 * time.Millisecond,
	}
	return h
}

func (h *livePowerHarness) poweredOff(within time.Duration) bool {
	select {
	case <-h.poweredO:
		return true
	case <-time.After(within):
		return false
	}
}

func TestLiveSessionOnlyOnTheLiveISO(t *testing.T) {
	t.Setenv(livePowerOffEnv, "")
	if newLiveSession(&bytes.Buffer{}) != nil {
		t.Fatal("direct power-off without the live launcher")
	}
	t.Setenv(livePowerOffEnv, "1")
	if newLiveSession(&bytes.Buffer{}) == nil {
		t.Fatal("the live launcher's setting was ignored")
	}
	// A nil session (not the live ISO) does nothing.
	var none *liveSession
	none.start()
	none.setBusy(true)
	none.turnOff("test")
}

func TestLiveMediumDeviceFromMountinfo(t *testing.T) {
	h := newLivePowerHarness(t)
	device, err := liveMediumDevice(h.session.mountinfo)
	if err != nil || device != "8:16" {
		t.Fatalf("device = %q, %v", device, err)
	}
	escaped := filepath.Join(t.TempDir(), "mountinfo")
	os.WriteFile(escaped, []byte("30 22 8:1 / /run/live/medium\\040old ro - vfat /dev/sda1 ro\n"), 0o600)
	if _, err := liveMediumDevice(escaped); err == nil {
		t.Fatal(`"/run/live/medium old" taken for the medium`)
	}
	if got := unescapeMountinfo(`/run/live/medium\040old`); got != "/run/live/medium old" {
		t.Fatalf("unescape = %q", got)
	}
	none := filepath.Join(t.TempDir(), "mountinfo")
	os.WriteFile(none, []byte("22 1 0:21 / /run/live/medium rw - tmpfs tmpfs rw\n"), 0o600)
	if _, err := liveMediumDevice(none); err == nil {
		t.Fatal("a virtual file system taken for the stick")
	}
}

// Pulling the stick when nothing is being written turns the machine off at once.
func TestLiveStickRemovedTurnsTheMachineOff(t *testing.T) {
	h := newLivePowerHarness(t)
	h.session.start()
	if !h.locked {
		t.Fatal("memory was not locked at start")
	}
	if h.poweredOff(50 * time.Millisecond) {
		t.Fatal("turned off with the stick in")
	}
	if err := os.RemoveAll(h.device); err != nil {
		t.Fatal(err)
	}
	if !h.poweredOff(2 * time.Second) {
		t.Fatalf("the machine stayed on after the stick was pulled; log %q", h.log.String())
	}
	if !strings.Contains(h.log.String(), "the USB stick was removed; turning the machine off.") {
		t.Fatalf("log = %q", h.log.String())
	}
	// Enter afterwards changes nothing: one power-off.
	h.session.turnOff("")
	if h.poweredOff(50 * time.Millisecond) {
		t.Fatal("powered off twice")
	}
}

// A card reader keeps its device and reports size 0 when the card is out.
func TestLiveStickSizeZeroCountsAsRemoved(t *testing.T) {
	h := newLivePowerHarness(t)
	h.session.start()
	if err := os.WriteFile(filepath.Join(h.device, "size"), []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !h.poweredOff(2 * time.Second) {
		t.Fatal("an empty card reader did not turn the machine off")
	}
}

// Pulling the stick while the installation writes does not turn the machine
// off: the installation's error stays on the screen, and Enter turns it off.
func TestLiveStickRemovedDuringInstallationLeavesTheErrorVisible(t *testing.T) {
	h := newLivePowerHarness(t)
	h.session.setBusy(true)
	h.session.start()
	os.RemoveAll(h.device)
	if h.poweredOff(200 * time.Millisecond) {
		t.Fatal("turned off during the installation")
	}
	if !strings.Contains(h.log.String(), "removed during the installation") {
		t.Fatalf("log = %q", h.log.String())
	}
	h.session.setBusy(false)
	h.session.turnOff("")
	if !h.poweredOff(time.Second) {
		t.Fatal("Enter did not turn the machine off")
	}
}

// Without a stick device (a CD drive's medium stays, a test VM with none) the
// installer still turns off on Enter.
func TestLiveWithoutAWatchableMediumStillTurnsOff(t *testing.T) {
	h := newLivePowerHarness(t)
	h.session.mountinfo = filepath.Join(t.TempDir(), "missing")
	h.session.lockMemory = func() error { return errors.New("not permitted") }
	h.session.start()
	if !strings.Contains(h.log.String(), "keep the USB stick in") || !strings.Contains(h.log.String(), "not watching the USB stick") {
		t.Fatalf("log = %q", h.log.String())
	}
	h.session.turnOff("")
	if !h.poweredOff(time.Second) {
		t.Fatal("Enter did not turn the machine off")
	}
}

// The graphical installer: an installation keeps the stick watcher from
// turning the machine off until it ends; Turn off then powers off directly.
func TestServeInstallationKeepsTheStickWatcherAway(t *testing.T) {
	live := newLivePowerHarness(t)
	h := newServeHarness(t)
	h.server.live = live.session
	choices := applianceChoices{Disk: "/dev/vda", Network: "dhcp", Channel: "stable"}
	if status, body := h.post("/api/install", serveInstallRequest{Choices: choices, EraseConfirmed: true}); status != http.StatusAccepted {
		t.Fatalf("install = %d %v", status, body)
	}
	<-h.started
	if !live.session.busy.Load() {
		t.Fatal("not busy while the installation writes")
	}
	h.engine <- engineMsg{Done: true, Percent: 1}
	deadline := time.Now().Add(2 * time.Second)
	for live.session.busy.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if live.session.busy.Load() {
		t.Fatal("still busy after the installation ended")
	}
}
