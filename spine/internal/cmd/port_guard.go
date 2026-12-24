package cmd

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

const (
	portGuardInterval = 5 * time.Second
	// portMoveAfter is how long the port in use has no cable before the box
	// moves to another one, so a cable that is only plugged in again, or a
	// switch that restarts, moves nothing.
	portMoveAfter = 30 * time.Second
	// portMoveAgain spaces the tries when no other port gives an address.
	portMoveAgain = time.Minute
)

// portGuard follows the network cable of an installed box from one wired port
// to another. It does nothing on a box with a chosen port or a fixed address
// (networkchange.AnyPort), on Wi-Fi, or while the port in use has its cable.
type portGuard struct {
	follows func() bool
	used    func() string
	ports   func() []networkPort
	// move makes another port the one in use; "" when it may not now.
	move func() (string, error)
	// moved brings the box's services to its new address.
	moved func(port string)
	now   func() time.Time
	log   func(format string, args ...any)

	lostAt time.Time // since when the port in use has no cable
	nextAt time.Time
}

func newPortGuard() *portGuard {
	return &portGuard{
		follows: func() bool { return networkchange.AnyPort(networkchange.DefaultRoot) && !onWiFi() },
		used:    func() string { return portInUse(networkchange.DefaultNetworkFile) },
		ports:   func() []networkPort { return networkPorts("/sys/class/net") },
		move:    moveNetworkPort,
		moved: func(string) {
			err := migrateForNetworkChange(context.Background(), func() error {
				_, err := runHostIPMigration(hostIPMigrationOptions{Reason: "network cable moved"})
				return err
			}, networkChangeMoveWait, 10*time.Second)
			if err != nil {
				hostIPLog("network cable: the box's services could not move yet: %v (the steady-state guard tries again)", err)
			}
		},
		now: time.Now,
		log: hostIPLog,
	}
}

func (g *portGuard) run() {
	for {
		time.Sleep(portGuardInterval)
		g.look()
	}
}

func (g *portGuard) look() {
	if !g.follows() {
		g.lostAt = time.Time{}
		return
	}
	used, other := g.used(), ""
	for _, port := range g.ports() {
		if port.wireless || !port.linked {
			continue
		}
		if port.name == used {
			g.lostAt, g.nextAt = time.Time{}, time.Time{}
			return
		}
		if other == "" {
			other = port.name
		}
	}
	now := g.now()
	if g.lostAt.IsZero() {
		g.lostAt = now
	}
	if other == "" || now.Sub(g.lostAt) < portMoveAfter || now.Before(g.nextAt) {
		return
	}
	g.log("network cable: %s has none, %s has one: using that port", used, other)
	port, err := g.move()
	g.nextAt = g.now().Add(portMoveAgain)
	switch {
	case err != nil:
		g.log("network cable: no other port gives the box an address (%v); trying again in %s", err, portMoveAgain)
	case port != "":
		g.log("network cable: the box uses %s now", port)
		g.lostAt, g.nextAt = time.Time{}, time.Time{}
		g.moved(port)
	}
}

// portInUse is the port the box's network file names.
func portInUse(file string) string {
	raw, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if name, ok := strings.CutPrefix(strings.TrimSpace(line), "Name="); ok {
			return name
		}
	}
	return ""
}

// moveNetworkPort runs the network step for the port alone, never during a
// network change, a System update, a recovery or a copy of the box.
func moveNetworkPort() (string, error) {
	release, err := networkchange.Hold(networkchange.DefaultRoot)
	if err != nil {
		return "", nil
	}
	defer release()
	admitted, err := systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}.AdmitOrdinary()
	if err != nil {
		return "", nil
	}
	defer admitted()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	run, err := bootStepCommand(ctx, "network", "YOUEYE_NETWORK_RUN=port", "YOUEYE_NETWORK_PORT_SECONDS=25")
	if err != nil {
		return "", err
	}
	run.Stdout = nil
	out, err := run.Output()
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return "", exit
		}
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}
