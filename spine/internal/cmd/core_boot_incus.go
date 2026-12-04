package cmd

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

// incus.service counts as started once the Incus daemon answers its API, before
// it has started the instances with boot.autostart (it starts them a few at a
// time, each OCI container taking up to five seconds, so how long that takes
// depends on how many apps the box has). Until it has, the daemon holds every
// instance change. The boot continuation of a System update (`update core
// resume --boot`) changes instances, so it waits for that readiness first.
//
// The wait runs inside the continuation's own process, not in a step before it:
// the API service's watchdog takes a lost request as nobody's when no process
// runs an `update core` command (systemupdate.CoreCommandRunning), and a
// separate waiting process would let it start a second continuation behind the
// boot unit's back while the autostart lasted longer than its idle time.
//
// There is no bound here: the unit's TimeoutStartSec bounds the whole command.

// coreBootIncusSocket is the daemon's unix socket; tests point it elsewhere.
var coreBootIncusSocket = "/var/lib/incus/unix.socket"

// coreBootIncusReady asks the Incus daemon once whether it is ready; tests replace it.
var coreBootIncusReady = incusDaemonReady

// coreBootIncusPoll is the pause between two asks; tests shorten it.
var coreBootIncusPoll = time.Second

// coreBootIncusSay is how long the wait goes on before it says so in the journal; tests shorten it.
var coreBootIncusSay = 30 * time.Second

func waitCoreBootIncusReady(ctx context.Context, log io.Writer) error {
	start := time.Now()
	said := false
	for {
		err := coreBootIncusReady(ctx)
		if err == nil {
			if said {
				fmt.Fprintf(log, "[core update] the Incus daemon is ready after %s; continuing\n", time.Since(start).Round(time.Second))
			}
			return nil
		}
		if !said && time.Since(start) >= coreBootIncusSay {
			fmt.Fprintf(log, "[core update] waiting for the Incus daemon to finish starting its instances (%s so far: %v)\n", time.Since(start).Round(time.Second), err)
			said = true
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("waiting for the Incus daemon to be ready: %w", ctx.Err())
		case <-time.After(coreBootIncusPoll):
		}
	}
}

// incusDaemonReady is one GET /internal/ready on the daemon's unix socket, with
// its own limit, so a daemon that died behind its activation socket never holds
// the wait.
func incusDaemonReady(ctx context.Context) error {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", coreBootIncusSocket)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 10 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://incus/internal/ready", nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("not ready yet (HTTP %d)", resp.StatusCode)
	}
	return nil
}
