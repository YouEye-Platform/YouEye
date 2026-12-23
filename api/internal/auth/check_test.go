package auth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type answer struct {
	status int
	body   string
}

func fakeIdentity(t *testing.T, answers map[string]answer, seen *[]map[string]any) Identity {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer key-1" || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("request %s %s %v", r.Method, r.URL, r.Header)
		}
		op := strings.TrimPrefix(r.URL.Path, "/internal/v1/")
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		body["op"] = op
		if seen != nil {
			*seen = append(*seen, body)
		}
		a, ok := answers[op]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(a.status)
		_, _ = io.WriteString(w, a.body)
	}))
	t.Cleanup(server.Close)
	return Identity{Base: server.URL + "/", Token: func() (string, error) { return "key-1", nil }}
}

func TestCheckAsksYouEyeIDWithTheResource(t *testing.T) {
	var seen []map[string]any
	expires := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	id := fakeIdentity(t, map[string]answer{"agents.check": {200, `{"result":{"subject":"s1","username":"ann","admin":true,"kind":"agent",` +
		`"grantId":"g1","clientName":"Claude Code","scopes":["apps:read"],"expiresAt":"` + expires + `"}}`}}, &seen)
	caller, err := id.Check(context.Background(), "tok", "https://home.example/mcp")
	if err != nil {
		t.Fatal(err)
	}
	if caller.Subject != "s1" || caller.GrantID != "g1" || caller.Credential != "tok" || !caller.Has(ScopeAppsRead) || caller.Has(ScopeNotificationsRead) {
		t.Fatalf("caller %+v", caller)
	}
	args := seen[0]["args"].([]any)[0].(map[string]any)
	if seen[0]["op"] != "agents.check" || args["credential"] != "tok" || args["resource"] != "https://home.example/mcp" {
		t.Fatalf("sent %v", seen[0])
	}
}

func TestCheckRefusals(t *testing.T) {
	past := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	for name, tc := range map[string]struct {
		answer  answer
		invalid bool
	}{
		"unknown":           {answer{200, `{"result":null}`}, true},
		"expired":           {answer{200, `{"result":{"subject":"s","grantId":"g","kind":"key","expiresAt":"` + past + `"}}`}, true},
		"no person":         {answer{200, `{"result":{"grantId":"g","kind":"key"}}`}, false},
		"strange kind":      {answer{200, `{"result":{"subject":"s","grantId":"g","kind":"root"}}`}, false},
		"refused":           {answer{422, `{"error":{"name":"Error","message":"no"}}`}, false},
		"YouEye ID is down": {answer{503, ``}, false},
	} {
		id := fakeIdentity(t, map[string]answer{"agents.check": tc.answer}, nil)
		_, err := id.Check(context.Background(), "tok", "https://home.example/mcp")
		if err == nil || errors.Is(err, ErrInvalid) != tc.invalid {
			t.Fatalf("%s: %v", name, err)
		}
	}
	id := fakeIdentity(t, nil, nil)
	if _, err := id.Check(context.Background(), "", "r"); !errors.Is(err, ErrInvalid) {
		t.Fatal("an empty credential reached YouEye ID")
	}
	if _, err := id.Check(context.Background(), strings.Repeat("x", 4097), "r"); !errors.Is(err, ErrInvalid) {
		t.Fatal("a huge credential reached YouEye ID")
	}
}

func TestBoxManageNeedsAnAdminsAgentOnTheHomeNetwork(t *testing.T) {
	c := &Caller{Scopes: []string{ScopeBoxManage}, Kind: KindAgent, Address: "192.168.1.20"}
	if c.Has(ScopeBoxManage) {
		t.Fatal("box:manage without admin")
	}
	c.Admin = true
	if !c.Has(ScopeBoxManage) {
		t.Fatal("admin lacks box:manage")
	}
	for _, address := range []string{"", "8.8.8.8", "127.0.0.1", "::1", "100.64.0.1", "2001:db8::1", "not an address"} {
		c.Address = address
		if c.Has(ScopeBoxManage) {
			t.Fatalf("box:manage from %q", address)
		}
	}
	c.Address = "::ffff:10.1.2.3"
	if !c.Has(ScopeBoxManage) {
		t.Fatal("an IPv4 address in IPv6 form")
	}
	c.Kind = KindKey
	if c.Has(ScopeBoxManage) {
		t.Fatal("box:manage with a personal key")
	}
	var none *Caller
	if none.Has(ScopeAppsRead) {
		t.Fatal("nil caller")
	}
}

func TestRecordAndRefusedCall(t *testing.T) {
	var seen []map[string]any
	id := fakeIdentity(t, map[string]answer{"agents.record": {200, `{"result":null}`}, "agents.site": {422, `{"error":{"name":"AgentRefusal","message":"no name","code":"x"}}`}}, &seen)
	if err := id.Record(context.Background(), &Caller{GrantID: "g1"}, map[string]string{"tool": "whoami"}); err != nil {
		t.Fatal(err)
	}
	args := seen[0]["args"].([]any)[0].(map[string]any)
	if args["grantId"] != "g1" || args["activity"].(map[string]any)["tool"] != "whoami" {
		t.Fatalf("sent %v", seen[0])
	}
	_, err := id.Site(context.Background())
	var refused *ErrRefused
	if !errors.As(err, &refused) || refused.Message != "no name" || refused.Code != "x" {
		t.Fatalf("site: %v", err)
	}
	broken := Identity{Base: "http://127.0.0.1:1", Token: func() (string, error) { return "", errors.New("no key file") }}
	if err := broken.Call(context.Background(), "agents.site", nil); err == nil || !strings.Contains(err.Error(), "no key file") {
		t.Fatalf("missing key: %v", err)
	}
}

type siteSource struct {
	sites []Site
	errs  []error
	asked int
}

func (s *siteSource) Site(context.Context) (Site, error) {
	i := s.asked
	s.asked++
	if i < len(s.errs) && s.errs[i] != nil {
		return Site{}, s.errs[i]
	}
	return s.sites[min(i, len(s.sites)-1)], nil
}

func TestSiteCache(t *testing.T) {
	first, second := Site{Resource: "https://a.example/mcp", Issuer: "https://id.a.example", Host: "a.example"},
		Site{Resource: "https://b.example/mcp", Issuer: "https://id.b.example", Host: "b.example"}
	src := &siteSource{errs: []error{errors.New("down")}, sites: []Site{{}, first, second}}
	cache := NewSiteCache(src, time.Hour)
	if _, err := cache.Get(context.Background()); err == nil {
		t.Fatal("no site and no error")
	}
	// Right after a failure it does not ask again.
	if _, err := cache.Get(context.Background()); err == nil || src.asked != 1 {
		t.Fatalf("asked again at once: %v, asked %d", err, src.asked)
	}
	cache.retry = 0
	if got, _ := cache.Get(context.Background()); got != first {
		t.Fatalf("got %+v", got)
	}
	if got, _ := cache.Get(context.Background()); got != first || src.asked != 2 {
		t.Fatalf("not cached: %+v asked %d", got, src.asked)
	}
	cache.ttl = 0
	if got, _ := cache.Get(context.Background()); got != second {
		t.Fatalf("not read again: %+v", got)
	}
	src.errs = append(src.errs, nil, nil, errors.New("down"))
	if got, err := cache.Get(context.Background()); err != nil || got != second {
		t.Fatalf("the last one is not kept while YouEye ID is down: %+v %v", got, err)
	}
}

// blockingSite answers once release is closed, counting the reads.
type blockingSite struct {
	release chan struct{}
	asked   atomic.Int32
	site    Site
}

func (s *blockingSite) Site(ctx context.Context) (Site, error) {
	s.asked.Add(1)
	<-s.release
	return s.site, nil
}

// A slow YouEye ID holds one read, not every request: with a Site known the others answer from it at once, and
// without one they wait for that single read.
func TestSiteCacheReadsOnceAtATime(t *testing.T) {
	src := &blockingSite{release: make(chan struct{}), site: Site{Resource: "https://a.example/mcp", Issuer: "https://id.a.example", Host: "a.example"}}
	cache := NewSiteCache(src, 0)
	results := make(chan Site, 5)
	for range 5 {
		go func() { site, _ := cache.Get(context.Background()); results <- site }()
	}
	time.Sleep(50 * time.Millisecond)
	close(src.release)
	for range 5 {
		if got := <-results; got != src.site {
			t.Fatalf("got %+v", got)
		}
	}
	if src.asked.Load() != 1 {
		t.Fatalf("asked %d times, want once", src.asked.Load())
	}
	// Known and stale, while a read hangs: the last Site at once.
	src.release = make(chan struct{})
	go func() { _, _ = cache.Get(context.Background()) }()
	time.Sleep(20 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if got, err := cache.Get(ctx); err != nil || got != src.site {
		t.Fatalf("stale site while a read runs: %+v %v", got, err)
	}
	close(src.release)
}

// scriptedSite answers each read with the next step: an error, a wait for the caller's end, or the site.
type scriptedSite struct {
	mu      sync.Mutex
	steps   []string
	started chan struct{}
	site    Site
}

func (s *scriptedSite) Site(ctx context.Context) (Site, error) {
	s.mu.Lock()
	step := s.steps[0]
	s.steps = s.steps[1:]
	s.mu.Unlock()
	switch step {
	case "fail":
		return Site{}, errors.New("down")
	case "hang":
		close(s.started)
		<-ctx.Done()
		return Site{}, ctx.Err()
	}
	return s.site, nil
}

// A read whose own caller gave up hands its waiters no old error: they read again.
func TestSiteCacheWaitersGetNoOldError(t *testing.T) {
	src := &scriptedSite{steps: []string{"fail", "hang", "ok"}, started: make(chan struct{}),
		site: Site{Resource: "https://a.example/mcp", Issuer: "https://id.a.example", Host: "a.example"}}
	cache := NewSiteCache(src, time.Hour)
	cache.retry = 0
	if _, err := cache.Get(context.Background()); err == nil {
		t.Fatal("the first read failed")
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() { _, _ = cache.Get(ctx) }()
	<-src.started
	result := make(chan error, 1)
	go func() {
		site, err := cache.Get(context.Background())
		if err == nil && site != src.site {
			err = errors.New("another site")
		}
		result <- err
	}()
	time.Sleep(20 * time.Millisecond)
	cancel()
	if err := <-result; err != nil {
		t.Fatalf("the waiter got %v", err)
	}
}

func TestHomeNetwork(t *testing.T) {
	for _, address := range []string{"10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.10", "169.254.1.1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", " 192.168.1.2 "} {
		if !HomeNetwork(address) {
			t.Errorf("%q is on the home network", address)
		}
	}
	for _, address := range []string{"", "192.169.0.1", "11.0.0.1", "0.0.0.0", "fec0::1", "::", "10.0.0.256", "172.32.0.1", "192.168.1.2:443"} {
		if HomeNetwork(address) {
			t.Errorf("%q is not on the home network", address)
		}
	}
}

func TestTimelineAsksYouEyeIDWithTheCredential(t *testing.T) {
	var seen []map[string]any
	id := fakeIdentity(t, map[string]answer{
		"agents.timeline":       {200, `{"result":{"access":"entries","identity":"s1","keyId":"k","privateKey":"p","wrapped":"w","mode":"once"}}`},
		"agents.timelineForget": {200, `{"result":true}`},
	}, &seen)
	access, err := id.Timeline(context.Background(), "tok", "https://home.example/mcp")
	if err != nil || access.Access != TimelineEntries || access.KeyID != "k" || access.PrivateKey != "p" || access.Wrapped != "w" || access.Mode != "once" {
		t.Fatalf("access %+v %v", access, err)
	}
	if args := seen[0]["args"].([]any)[0].(map[string]any); args["credential"] != "tok" || args["resource"] != "https://home.example/mcp" {
		t.Fatalf("args %v", args)
	}
	if err := id.ForgetTimeline(context.Background(), "tok", "https://home.example/mcp", "w"); err != nil {
		t.Fatal(err)
	}
	if args := seen[1]["args"].([]any)[0].(map[string]any); seen[1]["op"] != "agents.timelineForget" || args["wrapped"] != "w" {
		t.Fatalf("forget %v", seen[1])
	}
	if _, err := id.Timeline(context.Background(), "", "x"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("no credential: %v", err)
	}
	for body, want := range map[string]string{
		`{"result":null}`: "not valid",
		`{"result":{"access":"entries","identity":"s1"}}`: "no key",
		`{"result":{"access":"everything"}}`:              "neither",
	} {
		id := fakeIdentity(t, map[string]answer{"agents.timeline": {200, body}}, nil)
		if _, err := id.Timeline(context.Background(), "tok", "r"); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: %v", body, err)
		}
	}
}
