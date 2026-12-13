package coretry

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeCP answers the schema endpoints as the Control Panel does: the state of the marker's request, the step started
// by a POST of that same marker.
type fakeCP struct {
	mu       sync.Mutex
	state    string
	managed  bool
	starting int // answers 503 this many times first
	posts    []map[string]string
	tokens   []string
	paths    []string
}

const component = `"schema":"youeye.core-component.v1","role":"cp","requestId":"try-2222222222222222","manifestSHA256":"aa","artifactSHA256":"bb"`

func (f *fakeCP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens = append(f.tokens, r.Header.Get("X-CLI-Token"))
	f.paths = append(f.paths, r.Method+" "+r.URL.Path)
	if f.starting > 0 {
		f.starting--
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	if r.Method == http.MethodPost {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]string
		_ = json.Unmarshal(raw, &body)
		f.posts = append(f.posts, body)
		if body["requestId"] != "try-2222222222222222" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		f.state = "completed"
	}
	if !f.managed {
		_, _ = io.WriteString(w, `{"managed":false,"state":"unmanaged"}`)
		return
	}
	_, _ = io.WriteString(w, `{`+component+`,"managed":true,"state":"`+f.state+`"}`)
}

func client(url string) SchemaClient {
	return SchemaClient{BaseURL: url, Token: func() (string, error) { return "cli-token", nil }, Poll: time.Millisecond, Limit: 5 * time.Second}
}

// A pending step is started with the marker the part reports, once, after the part came up.
func TestSchemaStartsAPendingStep(t *testing.T) {
	cp := &fakeCP{state: "pending", managed: true, starting: 2}
	server := httptest.NewServer(cp)
	defer server.Close()
	if err := client(server.URL).Run(context.Background(), "cp"); err != nil {
		t.Fatal(err)
	}
	if len(cp.posts) != 1 || cp.posts[0]["requestId"] != "try-2222222222222222" || cp.posts[0]["artifactSHA256"] != "bb" || cp.posts[0]["role"] != "cp" {
		t.Fatalf("posts %v", cp.posts)
	}
	for _, token := range cp.tokens {
		if token != "cli-token" {
			t.Fatalf("token %q", token)
		}
	}
	if !strings.HasSuffix(cp.paths[0], "/api/appliance/core-component") {
		t.Fatalf("paths %v", cp.paths)
	}
}

// The dashboard's step goes through the Control Panel's core-ui endpoint; a completed or unmanaged part needs none.
func TestSchemaCompletedUnmanagedAndUI(t *testing.T) {
	cp := &fakeCP{state: "completed", managed: true}
	server := httptest.NewServer(cp)
	defer server.Close()
	if err := client(server.URL).Run(context.Background(), "ui"); err != nil {
		t.Fatal(err)
	}
	cp.managed = false
	if err := client(server.URL).Run(context.Background(), "cp"); err != nil {
		t.Fatal(err)
	}
	if len(cp.posts) != 0 || cp.paths[0] != "GET /api/appliance/core-ui" {
		t.Fatalf("posts %v, paths %v", cp.posts, cp.paths)
	}
	if err := client(server.URL).Run(context.Background(), "web"); err == nil {
		t.Fatal("an unknown role was taken")
	}
}

// An unknown end is an error at once; a part that never comes up ends at the limit.
func TestSchemaUnknownAndTimeout(t *testing.T) {
	cp := &fakeCP{state: "unknown", managed: true}
	server := httptest.NewServer(cp)
	defer server.Close()
	if err := client(server.URL).Run(context.Background(), "cp"); err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("unknown = %v", err)
	}
	cp.starting = 1 << 30
	c := client(server.URL)
	c.Limit = 50 * time.Millisecond
	if err := c.Run(context.Background(), "cp"); err == nil || !strings.Contains(err.Error(), "did not complete") {
		t.Fatalf("timeout = %v", err)
	}
}

// A refused start is an error.
func TestSchemaRefusedStart(t *testing.T) {
	cp := &fakeCP{state: "pending", managed: true}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusConflict)
			return
		}
		cp.ServeHTTP(w, r)
	}))
	defer server.Close()
	if err := client(server.URL).Run(context.Background(), "cp"); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("refused = %v", err)
	}
}
