package cmd

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

// downListener: until up, every connection to the fake Control Panel is closed at once (it restarts).
type downListener struct {
	net.Listener
	mu sync.Mutex
	up time.Time
}

func (l *downListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		l.mu.Lock()
		down := time.Now().Before(l.up)
		l.mu.Unlock()
		if !down {
			return conn, nil
		}
		_ = conn.Close()
	}
}

// installFake answers ping, an install's stream (whole, or cut after its first event) and the app queue.
type installFake struct {
	cut bool
	// dropFirst: the first install reaches the queue and its connection drops before any answer (a restart); the
	// queue answers the next one install-queued with that job.
	dropFirst bool
	posts     int32
	reads     int32
	// queue is what GET /api/market/queue shows of the job, read by read (the last one stays).
	queue []map[string]interface{}
}

func (f *installFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/api/ping":
		_, _ = w.Write([]byte(`{}`))
	case r.Method == http.MethodPost && r.URL.Path == "/api/market/install":
		post := atomic.AddInt32(&f.posts, 1)
		if f.dropFirst && post == 1 {
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				_ = conn.Close()
			}
			return
		}
		if f.dropFirst {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"An install of this app is already running","code":"install-queued","jobId":"job-memos-0123abcd"}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("X-App-Job", "job-memos-0123abcd")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: {\"step\":1,\"totalSteps\":9,\"status\":\"progress\",\"message\":\"Downloading the app image\"}\n\n"))
		w.(http.Flusher).Flush()
		if f.cut {
			panic(http.ErrAbortHandler)
		}
		_, _ = w.Write([]byte("data: {\"step\":9,\"totalSteps\":9,\"status\":\"success\",\"message\":\"Memos installed successfully!\"}\n\ndata: [DONE]\n\n"))
	case r.URL.Path == "/api/market/queue":
		read := int(atomic.AddInt32(&f.reads, 1)) - 1
		job := f.queue[min(read, len(f.queue)-1)]
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"jobs": []interface{}{job}, "blockedBy": nil})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func useRestartingFake(t *testing.T, downFor time.Duration, fake http.Handler) {
	t.Helper()
	server := httptest.NewUnstartedServer(fake)
	server.Listener = &downListener{Listener: server.Listener, up: time.Now().Add(downFor)}
	server.Start()
	t.Cleanup(server.Close)
	old, oldLimit, oldPoll, oldComing := controlClient, cpRestartWaitLimit, cpRestartPoll, cpComing
	oldFollowPoll, oldFollowLimit, oldStart, oldSleep := followPollInterval, followLimit, followStartLimit, followSleep
	controlClient = controlapi.NewClientAt(server.URL, "token")
	cpRestartWaitLimit, cpRestartPoll, cpComing = 2*time.Second, 10*time.Millisecond, func() bool { return true }
	followPollInterval, followLimit, followStartLimit, followSleep = time.Millisecond, 2*time.Second, 200*time.Millisecond, time.Sleep
	t.Cleanup(func() {
		controlClient, cpRestartWaitLimit, cpRestartPoll, cpComing = old, oldLimit, oldPoll, oldComing
		followPollInterval, followLimit, followStartLimit, followSleep = oldFollowPoll, oldFollowLimit, oldStart, oldSleep
	})
}

// The Control Panel restarts as the command starts (here 300 ms for the 20 s of a box): the install waits for it,
// says so once, and succeeds.
func TestAppInstallWaitsForARestartingControlPanel(t *testing.T) {
	fake := &installFake{}
	useRestartingFake(t, 300*time.Millisecond, fake)
	var err error
	printed := captureStdout(t, func() {
		if err = requireCP(); err == nil {
			err = runAppInstall("memos", map[string]interface{}{"appId": "memos"})
		}
	})
	if err != nil {
		t.Fatalf("install: %v\n%s", err, printed)
	}
	if strings.Count(printed, "The Control Panel is restarting; waiting up to 3 minutes") != 1 ||
		!strings.Contains(printed, "Memos installed successfully!") || fake.posts != 1 {
		t.Fatalf("posts %d, printed:\n%s", fake.posts, printed)
	}
}

// Still down at the limit: the command fails as it always did.
func TestRequireCPGivesUpAtTheLimit(t *testing.T) {
	useRestartingFake(t, time.Hour, &installFake{})
	cpRestartWaitLimit = 200 * time.Millisecond
	var err error
	printed := captureStdout(t, func() { err = requireCP() })
	if exitCode(err) != 1 || !strings.Contains(printed, "Control Panel is unreachable.") ||
		!strings.Contains(printed, "waiting up to 3 minutes") {
		t.Fatalf("err %v, printed:\n%s", err, printed)
	}
}

// Nothing says the Control Panel is restarting or starting (its container is stopped): it fails at once, as before.
func TestRequireCPDoesNotWaitForAStoppedControlPanel(t *testing.T) {
	useRestartingFake(t, time.Hour, &installFake{})
	cpComing = func() bool { return false }
	started := time.Now()
	var err error
	printed := captureStdout(t, func() { err = requireCP() })
	if exitCode(err) != 1 || strings.Contains(printed, "waiting") || time.Since(started) > time.Second {
		t.Fatalf("err %v after %s, printed:\n%s", err, time.Since(started), printed)
	}
}

// A restart cuts the install's stream: the CLI follows its job in the app queue and prints how it ended.
func TestAppInstallFollowsItsJobAfterACutStream(t *testing.T) {
	cases := []struct {
		name  string
		end   map[string]interface{}
		code  int
		words string
	}{
		{"installed", map[string]interface{}{"id": "job-memos-0123abcd", "name": "Memos", "state": "done",
			"result": map[string]interface{}{"success": true, "message": "Memos installed"}}, 0, "Memos installed successfully!"},
		{"failed", map[string]interface{}{"id": "job-memos-0123abcd", "name": "Memos", "state": "failed",
			"reason": "Downloading the app image failed"}, 1, "Downloading the app image failed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			running := map[string]interface{}{"id": "job-memos-0123abcd", "name": "Memos", "state": "running"}
			other := map[string]interface{}{"id": "job-other-0123abcd", "name": "Other", "state": "done"}
			fake := &installFake{cut: true, queue: []map[string]interface{}{other, running, running, tc.end}}
			useRestartingFake(t, 0, fake)
			var err error
			printed := captureStdout(t, func() { err = runAppInstall("memos", map[string]interface{}{"appId": "memos"}) })
			if exitCode(err) != tc.code || !strings.Contains(printed, tc.words) || !strings.Contains(printed, "following the install") {
				t.Fatalf("exit %d (%v), printed:\n%s", exitCode(err), err, printed)
			}
		})
	}
}

// The install reached the queue and the restart dropped its connection before any answer: the CLI sends it again,
// the queue answers that it is already queued, and the CLI follows that job instead of failing or installing twice.
func TestAppInstallSentAgainFollowsTheQueuedJob(t *testing.T) {
	done := map[string]interface{}{"id": "job-memos-0123abcd", "name": "Memos", "state": "done",
		"result": map[string]interface{}{"success": true, "message": "Memos installed"}}
	running := map[string]interface{}{"id": "job-memos-0123abcd", "name": "Memos", "state": "running"}
	fake := &installFake{dropFirst: true, queue: []map[string]interface{}{running, done}}
	useRestartingFake(t, 0, fake)
	var err error
	printed := captureStdout(t, func() {
		if err = requireCP(); err == nil {
			err = runAppInstall("memos", map[string]interface{}{"appId": "memos"})
		}
	})
	if err != nil || fake.posts != 2 || !strings.Contains(printed, "already queued; following it") ||
		!strings.Contains(printed, "Memos installed successfully!") {
		t.Fatalf("err %v posts %d, printed:\n%s", err, fake.posts, printed)
	}
}

// An install refused install-queued on its first send is another install, with its own choices: not followed.
func TestAppInstallAlreadyQueuedElsewhereIsRefused(t *testing.T) {
	fake := &installFake{dropFirst: true}
	atomic.StoreInt32(&fake.posts, 1) // the first send already happened elsewhere: this one is answered install-queued
	useRestartingFake(t, 0, fake)
	var err error
	printed := captureStdout(t, func() {
		if err = requireCP(); err == nil {
			err = runAppInstall("memos", map[string]interface{}{"appId": "memos"})
		}
	})
	if err == nil || strings.Contains(printed, "following it") || fake.reads != 0 {
		t.Fatalf("err %v reads %d, printed:\n%s", err, fake.reads, printed)
	}
}

// changeFake answers ping and an address change's stream, and records when the change arrived.
type changeFake struct {
	mu   sync.Mutex
	sent []time.Time
}

func (f *changeFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/api/ping":
		_, _ = w.Write([]byte(`{}`))
	case r.Method == http.MethodPost && r.URL.Path == "/api/setup/reconfigure":
		f.mu.Lock()
		f.sent = append(f.sent, time.Now())
		f.mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"step\":\"config\",\"status\":\"done\",\"message\":\"Configuration loaded\"}\n\n" +
			"data: {\"complete\":true,\"newUrl\":\"https://b.example.test\"}\n\ndata: [DONE]\n\n"))
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// useOwedRestart makes the restart the last change asked for owed until `until` (Spine holds it for app work).
func useOwedRestart(t *testing.T, until time.Time) {
	t.Helper()
	old := cpRestartOwed
	cpRestartOwed = func() bool { return time.Now().Before(until) }
	t.Cleanup(func() { cpRestartOwed = old })
}

// `youeye domain set B` right after A and an app install: the restart A asked for is still owed. The CLI waits for it
// (saying so once), then sends B, which the restart can no longer cut off.
func TestAddressChangeWaitsForTheOwedRestart(t *testing.T) {
	fake := &changeFake{}
	useRestartingFake(t, 0, fake)
	made := time.Now().Add(300 * time.Millisecond)
	useOwedRestart(t, made)
	var err error
	printed := captureStdout(t, func() {
		if err = requireCP(); err == nil {
			err = streamURLChange("/api/setup/reconfigure", map[string]interface{}{"domain": "b.example.test"})
		}
	})
	if err != nil {
		t.Fatalf("change: %v\n%s", err, printed)
	}
	if len(fake.sent) != 1 || fake.sent[0].Before(made) {
		t.Fatalf("sent %v, restart made at %v", fake.sent, made)
	}
	if strings.Count(printed, controlapi.RestartWaitLine) != 1 || !strings.Contains(printed, "Configuration applied for https://b.example.test") {
		t.Fatalf("printed:\n%s", printed)
	}
}

// No restart owed: the change goes at once, without a word about waiting.
func TestAddressChangeWithoutAnOwedRestartGoesAtOnce(t *testing.T) {
	fake := &changeFake{}
	useRestartingFake(t, 0, fake)
	asked := 0
	old := cpRestartOwed
	cpRestartOwed = func() bool { asked++; return false }
	t.Cleanup(func() { cpRestartOwed = old })
	started := time.Now()
	var err error
	printed := captureStdout(t, func() {
		if err = requireCP(); err == nil {
			err = streamURLChange("/api/setup/reconfigure", map[string]interface{}{"domain": "b.example.test"})
		}
	})
	if err != nil || len(fake.sent) != 1 || strings.Contains(printed, controlapi.RestartWaitLine) || time.Since(started) > time.Second {
		t.Fatalf("err %v sent %d after %s, printed:\n%s", err, len(fake.sent), time.Since(started), printed)
	}
	if asked == 0 {
		t.Fatal("the change went without asking whether a restart is owed")
	}
}

// Still owed at the limit (a long app install holds it): the change is sent all the same, and the Control Panel's
// own refusal (it refuses a change while its restart is owed, before anything moves) is what the owner reads.
func TestAddressChangeSentAtTheLimitWhileTheRestartIsStillOwed(t *testing.T) {
	fake := &changeFake{}
	useRestartingFake(t, 0, fake)
	cpRestartWaitLimit = 200 * time.Millisecond
	useOwedRestart(t, time.Now().Add(time.Hour))
	started := time.Now()
	var err error
	printed := captureStdout(t, func() {
		if err = requireCP(); err == nil {
			err = streamURLChange("/api/setup/reconfigure", map[string]interface{}{"domain": "b.example.test"})
		}
	})
	if err != nil || len(fake.sent) != 1 || time.Since(started) < 200*time.Millisecond || time.Since(started) > 2*time.Second {
		t.Fatalf("err %v sent %d after %s, printed:\n%s", err, len(fake.sent), time.Since(started), printed)
	}
}

// The CLI's waits ask Spine's API service, never its record alone: a record nobody serves makes no restart, and
// waiting for it would hold `youeye domain set` (and every command whose Control Panel does not answer) for the limit.
func TestRestartWaitsAskTheServedStatus(t *testing.T) {
	if reflect.ValueOf(restartComing).Pointer() != reflect.ValueOf(api.ControlRestartComing).Pointer() {
		t.Fatal("the CLI's restart waits do not use api.ControlRestartComing")
	}
}
