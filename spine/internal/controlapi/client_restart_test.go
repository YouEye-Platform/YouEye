package controlapi

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// restartingListener is a Control Panel that restarts: until up, every connection is taken and closed at once (as
// the box's port does while nothing listens behind it).
type restartingListener struct {
	net.Listener
	mu sync.Mutex
	up time.Time
}

func (l *restartingListener) Accept() (net.Conn, error) {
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

func restartingServer(t *testing.T, downFor time.Duration, handler http.Handler) *httptest.Server {
	t.Helper()
	server := httptest.NewUnstartedServer(handler)
	server.Listener = &restartingListener{Listener: server.Listener, up: time.Now().Add(downFor)}
	server.Start()
	t.Cleanup(server.Close)
	return server
}

func answering(t *testing.T, posts *int32) http.Handler {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ping" {
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		atomic.AddInt32(posts, 1)
		_, _ = w.Write([]byte(`{"started":true}`))
	})
}

func waitingClient(url string, limit time.Duration, coming bool, said *int32) *Client {
	client := NewClientAt(url, "token")
	client.SetRestartWait(&RestartWait{Limit: limit, Poll: 10 * time.Millisecond,
		Coming: func() bool { return coming }, Say: func() { atomic.AddInt32(said, 1) }})
	return client
}

// A request that finds the Control Panel restarting waits for it. A read is sent again; the waiting line is said once.
// A request that changes something is not sent twice after a dropped connection (it may have been done before the
// restart): the CLI says so once the Control Panel answers again.
func TestRequestWaitsForARestartingControlPanel(t *testing.T) {
	var posts, said int32
	server := restartingServer(t, 300*time.Millisecond, answering(t, &posts))
	client := waitingClient(server.URL, 5*time.Second, true, &said)
	// The closed connection shows either before the request went out (a broken pipe: sent again) or after (EOF or a
	// reset: it may have been done, so it is not).
	answer, err := client.Post("/api/apps/notes/start", nil)
	var restarted *RestartedError
	sentAgain := err == nil && answer["started"] == true
	if !sentAgain && (!errors.As(err, &restarted) || !strings.Contains(err.Error(), "may or may not have been done")) {
		t.Fatalf("Post across a restart: %v, want RestartedError or an answer", err)
	}
	if _, err := client.Get("/api/apps"); err != nil {
		t.Fatal(err)
	}
	want := int32(1)
	if sentAgain {
		want = 2
	}
	if posts != want || said != 1 {
		t.Fatalf("requests %d (sent again %v), said %d; want %d and the line once", posts, sentAgain, said, want)
	}
}

// A request that the Control Panel took and whose connection it then dropped (killed in the middle of it) is never
// sent again: it may have been done.
func TestAChangeTheControlPanelTookIsNotSentTwice(t *testing.T) {
	var posts, said int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ping" {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		atomic.AddInt32(&posts, 1)
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = conn.Close()
		}
	}))
	defer server.Close()
	client := waitingClient(server.URL, 5*time.Second, true, &said)
	_, err := client.Post("/api/apps/sonarr/connections", map[string]string{"to": "prowlarr"})
	var restarted *RestartedError
	if !errors.As(err, &restarted) || posts != 1 {
		t.Fatalf("err %v after %d requests; want RestartedError after one", err, posts)
	}
}

// A refused connection reached nothing: the request is sent again once the Control Panel listens.
func TestARefusedChangeIsSentAgain(t *testing.T) {
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := probe.Addr().String()
	_ = probe.Close()
	var posts, said int32
	go func() {
		time.Sleep(300 * time.Millisecond)
		listener, err := net.Listen("tcp", address)
		if err != nil {
			return
		}
		server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: answering(t, &posts)}}
		server.Start()
		t.Cleanup(server.Close)
	}()
	client := waitingClient("http://"+address, 5*time.Second, true, &said)
	answer, err := client.Post("/api/apps/notes/start", nil)
	if err != nil || answer["started"] != true || posts != 1 || said != 1 {
		t.Fatalf("answer %v err %v posts %d said %d", answer, err, posts, said)
	}
}

// Down past the limit, the request fails as it did before.
func TestRequestGivesUpAtTheLimit(t *testing.T) {
	var posts, said int32
	server := restartingServer(t, time.Hour, answering(t, &posts))
	client := waitingClient(server.URL, 200*time.Millisecond, true, &said)
	started := time.Now()
	_, err := client.Post("/api/apps/notes/start", nil)
	if err == nil || !strings.Contains(err.Error(), "control panel unreachable") {
		t.Fatalf("err %v, want unreachable", err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("waited %s past a 200 ms limit", elapsed)
	}
	if posts != 0 || said != 1 {
		t.Fatalf("requests %d, said %d", posts, said)
	}
}

// When nothing says the Control Panel is restarting or starting, a Control Panel that does not answer fails at once.
func TestRequestDoesNotWaitWhenNothingIsComing(t *testing.T) {
	var posts, said int32
	server := restartingServer(t, time.Hour, answering(t, &posts))
	client := waitingClient(server.URL, 5*time.Second, false, &said)
	started := time.Now()
	if _, err := client.Get("/api/apps"); err == nil {
		t.Fatal("answered")
	}
	if time.Since(started) > 2*time.Second || said != 0 {
		t.Fatalf("waited (said %d)", said)
	}
}

// A 502 or 503 from in front of the Control Panel is waited out; the Control Panel's own 503 (JSON with an error) is
// its answer, returned as it is.
func TestProxyAnswersAreWaitedOutOwnAnswersAreNot(t *testing.T) {
	var gateway int32 = 2
	var said, own int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/ping" && atomic.LoadInt32(&gateway) > 0:
			atomic.AddInt32(&gateway, -1)
			w.WriteHeader(http.StatusBadGateway)
		case r.URL.Path == "/api/ping":
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/api/market/queue":
			atomic.AddInt32(&own, 1)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"The queue is unavailable"}`))
		case atomic.LoadInt32(&gateway) > 0:
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("<html>502 Bad Gateway</html>"))
		default:
			_, _ = w.Write([]byte(`{"apps":[]}`))
		}
	}))
	defer server.Close()
	client := waitingClient(server.URL, 5*time.Second, true, &said)
	if _, err := client.Get("/api/apps"); err != nil {
		t.Fatalf("Get through a restart: %v", err)
	}
	_, err := client.Get("/api/market/queue")
	var answer *HTTPError
	if !errors.As(err, &answer) || answer.StatusCode != http.StatusServiceUnavailable || answer.Field("error") != "The queue is unavailable" {
		t.Fatalf("own 503: %v", err)
	}
	if own != 1 || said != 1 {
		t.Fatalf("own answer asked %d times, said %d", own, said)
	}
}

// A stream request (an install) waits for the restart too, and its job is read from the stream's header.
func TestStreamWaitsForARestartAndNamesItsJob(t *testing.T) {
	var posts, said int32
	server := restartingServer(t, 300*time.Millisecond, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ping" {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		atomic.AddInt32(&posts, 1)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("X-App-Job", "job-memos-0123abcd")
		_, _ = w.Write([]byte("data: {\"status\":\"success\",\"message\":\"Memos installed successfully!\"}\n\ndata: [DONE]\n\n"))
	}))
	client := waitingClient(server.URL, 5*time.Second, true, &said)
	var events []SSEEvent
	job, err := client.PostSSEJob("/api/market/install", map[string]string{"appId": "memos"}, func(e SSEEvent) { events = append(events, e) })
	if err != nil || job != "job-memos-0123abcd" || len(events) != 1 || posts != 1 || said != 1 {
		t.Fatalf("job %q err %v events %d posts %d said %d", job, err, len(events), posts, said)
	}
}

// Without a RestartWait (Spine's own calls), nothing waits.
func TestNoRestartWaitNoWait(t *testing.T) {
	var posts int32
	server := restartingServer(t, time.Hour, answering(t, &posts))
	started := time.Now()
	if _, err := NewClientAt(server.URL, "token").Get("/api/apps"); err == nil || time.Since(started) > 2*time.Second {
		t.Fatalf("err %v after %s", err, time.Since(started))
	}
}

// An answer counts as one to a request sent again only when an earlier try may have reached the Control Panel: after
// a refused connection, a "queued" answer is about some other request, never this one's own first try.
func TestResentOnlyAfterATryThatMayHaveReached(t *testing.T) {
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := probe.Addr().String()
	_ = probe.Close()
	var posts, said int32
	go func() {
		time.Sleep(300 * time.Millisecond)
		listener, err := net.Listen("tcp", address)
		if err != nil {
			return
		}
		server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: answering(t, &posts)}}
		server.Start()
		t.Cleanup(server.Close)
	}()
	client := waitingClient("http://"+address, 5*time.Second, true, &said)
	resp, resent, err := client.sendCounted(client.httpClient, http.MethodPost, "/api/apps/notes/install", nil, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resent || posts != 1 {
		t.Fatalf("resent %v after %d requests; a refused try reached nothing", resent, posts)
	}

	var dropped int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ping" {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		if atomic.AddInt32(&dropped, 1) == 1 {
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				_ = conn.Close()
			}
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()
	client = waitingClient(server.URL, 5*time.Second, true, &said)
	resp, resent, err = client.sendCounted(client.httpClient, http.MethodPost, "/api/apps/notes/install", nil, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if !resent || dropped != 2 {
		t.Fatalf("resent %v after %d requests; a dropped try may have reached it", resent, dropped)
	}
}
