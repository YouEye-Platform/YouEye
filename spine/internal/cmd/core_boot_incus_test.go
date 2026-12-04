package cmd

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func stubCoreBootIncus(t *testing.T, ready func(context.Context) error, say time.Duration) {
	t.Helper()
	oldReady, oldPoll, oldSay := coreBootIncusReady, coreBootIncusPoll, coreBootIncusSay
	coreBootIncusReady, coreBootIncusPoll, coreBootIncusSay = ready, time.Millisecond, say
	t.Cleanup(func() { coreBootIncusReady, coreBootIncusPoll, coreBootIncusSay = oldReady, oldPoll, oldSay })
}

func TestCoreBootWaitsForTheIncusDaemonsReadiness(t *testing.T) {
	asks := 0
	stubCoreBootIncus(t, func(context.Context) error {
		asks++
		if asks < 4 {
			return errors.New("not ready yet (HTTP 503)")
		}
		return nil
	}, 0)
	var log bytes.Buffer
	if err := waitCoreBootIncusReady(context.Background(), &log); err != nil {
		t.Fatal(err)
	}
	if asks != 4 {
		t.Fatalf("asked %d times, want 4", asks)
	}
	out := log.String()
	if strings.Count(out, "waiting for the Incus daemon to finish starting its instances") != 1 || !strings.Contains(out, "HTTP 503") {
		t.Fatalf("the wait is not said once with its reason:\n%s", out)
	}
	if !strings.Contains(out, "the Incus daemon is ready after") {
		t.Fatalf("the end of the wait is not said:\n%s", out)
	}
}

func TestCoreBootSaysNothingWhenTheIncusDaemonIsReadySoon(t *testing.T) {
	asks := 0
	stubCoreBootIncus(t, func(context.Context) error {
		asks++
		if asks < 3 {
			return errors.New("not ready yet")
		}
		return nil
	}, time.Hour)
	var log bytes.Buffer
	if err := waitCoreBootIncusReady(context.Background(), &log); err != nil {
		t.Fatal(err)
	}
	if log.Len() != 0 {
		t.Fatalf("a short wait wrote to the journal:\n%s", log.String())
	}
}

func TestCoreBootIncusWaitEndsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	asks := 0
	stubCoreBootIncus(t, func(context.Context) error {
		asks++
		if asks == 3 {
			cancel()
		}
		return errors.New("not ready yet")
	}, time.Hour)
	err := waitCoreBootIncusReady(ctx, &bytes.Buffer{})
	if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "waiting for the Incus daemon to be ready") {
		t.Fatalf("err = %v", err)
	}
}

// The wait runs in the `update core resume --boot` process itself, after a
// retained request is found and before it is continued: a step before the
// command would hide the boot unit from the API service's watchdog.
func TestCoreBootContinuationWaitsForIncusInItsOwnProcess(t *testing.T) {
	raw, err := os.ReadFile("core_commands.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	boot := strings.Index(src, "if boot {")
	read := strings.Index(src[boot:], "j, err := m.Read()")
	wait := strings.Index(src[boot:], "waitCoreBootIncusReady(cmd.Context()")
	request := strings.Index(src[boot:], "request = j.RequestID")
	if boot < 0 || read < 0 || wait < read || request < wait {
		t.Fatal("the boot continuation does not wait for the Incus daemon between reading the journal and continuing")
	}
	unit, err := os.ReadFile("../../../appliance/systemd/youeye-core-update.service")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(unit), "ExecStartPre=") {
		t.Fatal("youeye-core-update.service runs a step before the continuation")
	}
}

func TestIncusDaemonReadyAsksTheSocketForReadiness(t *testing.T) {
	dir, err := os.MkdirTemp("", "incus")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := dir + "/unix.socket"
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	status := http.StatusServiceUnavailable
	var paths []string
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.Method+" "+r.URL.Path)
		w.WriteHeader(status)
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	old := coreBootIncusSocket
	coreBootIncusSocket = socket
	t.Cleanup(func() { coreBootIncusSocket = old })

	if err := incusDaemonReady(context.Background()); err == nil || !strings.Contains(err.Error(), "HTTP 503") {
		t.Fatalf("a starting daemon counted as ready: %v", err)
	}
	status = http.StatusOK
	if err := incusDaemonReady(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(paths) != 2 || paths[0] != "GET /internal/ready" {
		t.Fatalf("asked %v", paths)
	}
	coreBootIncusSocket = dir + "/missing.socket"
	if err := incusDaemonReady(context.Background()); err == nil {
		t.Fatal("a daemon with no socket counted as ready")
	}
}
