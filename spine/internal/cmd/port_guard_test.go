package cmd

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type guardedBox struct {
	portGuard
	clock  time.Time
	cable  map[string]bool
	moves  []time.Duration
	served []string
}

func newGuardedBox() *guardedBox {
	b := &guardedBox{clock: time.Unix(1_800_000_000, 0), cable: map[string]bool{"eno1": true, "eno2": false}}
	start, used := b.clock, "eno1"
	b.portGuard = portGuard{
		follows: func() bool { return true },
		used:    func() string { return used },
		ports: func() []networkPort {
			return []networkPort{{name: "eno1", linked: b.cable["eno1"]}, {name: "eno2", linked: b.cable["eno2"]}, {name: "wlp1s0", linked: true, wireless: true}}
		},
		move: func() (string, error) {
			b.moves = append(b.moves, b.clock.Sub(start))
			for _, port := range []string{"eno1", "eno2"} {
				if b.cable[port] {
					used = port
					return port, nil
				}
			}
			return "", errors.New("no address")
		},
		moved: func(port string) { b.served = append(b.served, port) },
		now:   func() time.Time { return b.clock },
		log:   func(string, ...any) {},
	}
	return b
}

func (b *guardedBox) pass(d time.Duration) {
	for end := b.clock.Add(d); b.clock.Before(end); {
		b.clock = b.clock.Add(portGuardInterval)
		b.look()
	}
}

func TestTheBoxFollowsItsCable(t *testing.T) {
	b := newGuardedBox()
	b.pass(time.Hour)
	b.cable["eno1"], b.cable["eno2"] = false, true
	b.pass(2 * time.Minute)
	if len(b.moves) != 1 || b.moves[0] < time.Hour+portMoveAfter || b.moves[0] > time.Hour+portMoveAfter+2*portGuardInterval || fmt.Sprint(b.served) != "[eno2]" {
		t.Fatalf("moves %v, services on %v", b.moves, b.served)
	}
	// The other cable back in: the box stays where it is.
	b.cable["eno1"] = true
	b.pass(time.Hour)
	if len(b.moves) != 1 {
		t.Fatalf("a second cable moved the box: %v", b.moves)
	}
}

func TestACableThatComesAndGoesMovesNothing(t *testing.T) {
	b := newGuardedBox()
	b.cable["eno2"] = true
	for range 100 {
		b.cable["eno1"] = false
		b.pass(portMoveAfter - portGuardInterval)
		b.cable["eno1"] = true
		b.pass(portGuardInterval)
	}
	if len(b.moves) != 0 {
		t.Fatalf("moved at %v", b.moves)
	}
}

func TestTheBoxStaysWithoutAnotherCable(t *testing.T) {
	b := newGuardedBox()
	b.cable["eno1"] = false
	b.pass(time.Hour)
	if len(b.moves) != 0 {
		t.Fatalf("moved at %v", b.moves)
	}
	// A cable in the other port then counts at once.
	b.cable["eno2"] = true
	b.pass(portGuardInterval)
	if len(b.moves) != 1 {
		t.Fatalf("moves %v", b.moves)
	}
	// No address there: tried once a minute.
	b = newGuardedBox()
	b.cable["eno1"], b.cable["eno2"] = false, true
	b.move = func() (string, error) {
		b.moves = append(b.moves, 0)
		return "", errors.New("no address")
	}
	b.pass(10*time.Minute + portMoveAfter)
	if len(b.moves) < 9 || len(b.moves) > 11 || len(b.served) != 0 {
		t.Fatalf("%d tries, services on %v", len(b.moves), b.served)
	}
}

func TestABoxWithAChosenPortStays(t *testing.T) {
	b := newGuardedBox()
	b.follows = func() bool { return false }
	b.cable["eno1"], b.cable["eno2"] = false, true
	b.pass(time.Hour)
	if len(b.moves) != 0 {
		t.Fatalf("moved at %v", b.moves)
	}
}

func TestPortInUse(t *testing.T) {
	file := filepath.Join(t.TempDir(), "20-youeye.network")
	for body, want := range map[string]string{
		"[Match]\nName=eno2\n\n[Network]\nDHCP=ipv4\n":                    "eno2",
		"[Match]\nMACAddress=02:00:00:00:00:01\n\n[Network]\nDHCP=ipv4\n": "",
	} {
		if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := portInUse(file); got != want {
			t.Fatalf("%q: %q", body, got)
		}
	}
}
