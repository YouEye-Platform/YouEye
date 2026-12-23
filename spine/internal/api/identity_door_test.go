package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

func testIdentityDoor(t *testing.T, dataRoot string) http.Handler {
	t.Helper()
	ok := func(body string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }
	}
	return newIdentityDoor(identityDoorDeps{
		health: ok(`{"status":"ok"}`),
		loadConfig: func() (*YouEyeConfig, error) {
			return &YouEyeConfig{SiteName: "Home", Domain: "box.example", Subdomains: map[string]string{"identity": "id", "ui": "home"},
				SetupCompleted: true, Language: "de", Timezone: "Europe/Berlin",
				Extra:   map[string]string{"site_name_style": "rainbow", "smtp_password_file": "/var/lib/youeye/mail/secret"},
				Foreign: map[string]interface{}{"identity": map[string]interface{}{"provider": "youeye-id"}, "tls_acme_account_key_file": "/x"}}, nil
		},
		incusQuery: func(ctx context.Context, path string) ([]byte, error) {
			switch path {
			case "/1.0/instances/youeye-caddy/state":
				return []byte(`{"network":{"lo":{"addresses":[{"address":"127.0.0.1"}]},"eth0":{"addresses":[{"address":"10.20.30.13"},{"address":"fd42::13"}]},"app1":{"addresses":[{"address":"10.99.0.2"}]}}}`), nil
			case "/1.0/networks":
				return []byte(`["/1.0/networks/incusbr0","/1.0/networks/ens18","/1.0/networks/yeapp1"]`), nil
			case "/1.0/networks/incusbr0":
				return []byte(`{"managed":true,"config":{"ipv4.address":"10.20.30.1/24","ipv6.address":"fd42::1/64"}}`), nil
			case "/1.0/networks/ens18":
				return []byte(`{"managed":false,"config":{"ipv4.address":"192.168.1.5/24"}}`), nil
			case "/1.0/networks/yeapp1":
				return []byte(`{"managed":true,"config":{"ipv4.address":"10.99.0.1/30"}}`), nil
			}
			return nil, fmt.Errorf("unexpected query %s", path)
		},
		hostAddresses: func([]string) map[string][]string { return nil },
		dataRoot:      dataRoot,
		dbPaused:      func(string) (bool, error) { return true, nil },
		installedUID:  os.Getuid(),
		branding: func(context.Context) (identityBranding, error) {
			return identityBranding{SiteName: "Home", SiteNameStyle: json.RawMessage(`{"color":"#123456"}`)}, nil
		},
		dashboard: func(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
			return http.StatusOK, append([]byte(method+" "+path+" "), body...), nil
		},
	})
}

func doorRequest(t *testing.T, door http.Handler, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	door.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader("{}")))
	return w
}

func TestIdentityDoorRefusesEverythingElse(t *testing.T) {
	door := testIdentityDoor(t, t.TempDir())
	// Paths of the control socket that change the box or read secrets: none is on the door.
	for _, path := range []string{"/api/postgres/credentials", "/api/auth/verify", "/api/control/sso", "/api/control/restart", "/api/ui/sso", "/api/core/ui", "/api/core/identity/restart", "/api/pihole/credentials",
		"/api/console", "/api/backup/run", "/api/app-exec", "/api/appliance/core-update/apply", "/api/releases/channel", "/api/support/report",
		"/api/config/", "/api/identity", "/api/identity/peers/x", "/", "/api/version", "/api/status"} {
		if got := doorRequest(t, door, http.MethodGet, path).Code; got != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, got)
		}
		if got := doorRequest(t, door, http.MethodPost, path).Code; got != http.StatusNotFound {
			t.Errorf("POST %s = %d, want 404", path, got)
		}
	}
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		if got := doorRequest(t, door, method, "/api/identity/app-launch-permissions").Code; got != http.StatusMethodNotAllowed {
			t.Errorf("%s app-launch-permissions = %d, want 405", method, got)
		}
	}
	for _, path := range []string{"/api/health", "/api/config", "/api/identity/peers", "/api/identity/apps", "/api/identity/database-pause", "/api/identity/branding"} {
		for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
			if got := doorRequest(t, door, method, path).Code; got != http.StatusMethodNotAllowed {
				t.Errorf("%s %s = %d, want 405", method, path, got)
			}
		}
		if got := doorRequest(t, door, http.MethodGet, path).Code; got != http.StatusOK {
			t.Errorf("GET %s = %d, want 200", path, got)
		}
	}
}

func TestIdentityDoorConfigIsTheSignInKeysOnly(t *testing.T) {
	w := doorRequest(t, testIdentityDoor(t, t.TempDir()), http.MethodGet, "/api/config")
	var got map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	want := map[string]interface{}{
		"site_name": "Home", "domain": "box.example", "subdomains": map[string]interface{}{"identity": "id", "ui": "home"},
		"setup_completed": true, "language": "de", "identity": map[string]interface{}{"provider": "youeye-id"},
		"extra": map[string]interface{}{"site_name_style": "rainbow"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("config = %v, want %v", got, want)
	}
}

func TestIdentityDoorPeers(t *testing.T) {
	w := doorRequest(t, testIdentityDoor(t, t.TempDir()), http.MethodGet, "/api/identity/peers")
	var got identityPeers
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	want := identityPeers{Caddy: []string{"10.20.30.13", "10.99.0.2", "fd42::13"}, Shared: []string{"10.20.30.1", "10.99.0.1", "fd42::1"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("peers = %+v, want %+v", got, want)
	}
	failing := newIdentityDoor(identityDoorDeps{incusQuery: func(context.Context, string) ([]byte, error) { return []byte(`{"network":{}}`), nil }})
	if code := doorRequest(t, failing, http.MethodGet, "/api/identity/peers").Code; code != http.StatusServiceUnavailable {
		t.Fatalf("no Caddy address: %d, want 503", code)
	}
}

// fakePeerIncus answers the reads of identityPeerReader and records them.
type fakePeerIncus struct {
	mu       sync.Mutex
	paths    []string
	networks map[string]string
	order    []string
	failing  map[string]bool
	// slow: a network's read waits for its channel to close (or its context).
	slow map[string]chan struct{}
}

func (f *fakePeerIncus) query(ctx context.Context, path string) ([]byte, error) {
	f.mu.Lock()
	f.paths = append(f.paths, path)
	if name, ok := strings.CutPrefix(path, "/1.0/networks/"); ok && f.slow[name] != nil {
		release := f.slow[name]
		f.mu.Unlock()
		select {
		case <-release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		f.mu.Lock()
	}
	defer f.mu.Unlock()
	switch path {
	case "/1.0/instances/youeye-caddy/state":
		return []byte(`{"network":{"eth0":{"addresses":[{"address":"10.20.30.13"}]}}}`), nil
	case "/1.0/networks":
		urls := []string{}
		for _, name := range f.order {
			urls = append(urls, "/1.0/networks/"+name)
		}
		return json.Marshal(urls)
	}
	if name, ok := strings.CutPrefix(path, "/1.0/networks/"); ok {
		if f.failing[name] {
			return nil, fmt.Errorf("incus GET %s: busy", path)
		}
		if body, ok := f.networks[name]; ok {
			return []byte(body), nil
		}
		return nil, fmt.Errorf("incus GET %s: %w", path, errIncusNotFound)
	}
	return nil, fmt.Errorf("unexpected query %s", path)
}

func (f *fakePeerIncus) took() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := append([]string(nil), f.paths...)
	f.paths = nil
	sort.Strings(out)
	return out
}

func TestIdentityPeersNeverReadTheWholeNetworkList(t *testing.T) {
	incus := &fakePeerIncus{
		networks: map[string]string{
			"incusbr0": `{"managed":true,"config":{"ipv4.address":"10.20.30.1/24"}}`,
			"yeapp1":   `{"managed":true,"config":{"ipv4.address":"10.99.0.1/30"}}`,
			"ens18":    `{"managed":false,"config":{}}`,
		},
		order: []string{"incusbr0", "yeapp1", "ens18", "veth-gone"},
	}
	clock := time.Date(2026, 12, 19, 8, 0, 0, 0, time.UTC)
	reader := newIdentityPeerReader(incus.query)
	reader.now = func() time.Time { return clock }
	live := map[string][]string{}
	reader.hostAddresses = func([]string) map[string][]string { return live }
	ask := func() identityPeers {
		t.Helper()
		roles, err := reader.roles(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return roles
	}
	want := identityPeers{Caddy: []string{"10.20.30.13"}, Shared: []string{"10.20.30.1", "10.99.0.1"}}
	if got := ask(); !reflect.DeepEqual(got, want) { // veth-gone: 404 since the list, not partial
		t.Fatalf("roles = %+v, want %+v", got, want)
	}
	first := incus.took()
	for _, path := range first {
		if strings.Contains(path, "recursion") {
			t.Fatalf("asked Incus for %s", path)
		}
	}
	if want := []string{"/1.0/instances/youeye-caddy/state", "/1.0/networks", "/1.0/networks/ens18", "/1.0/networks/incusbr0", "/1.0/networks/veth-gone", "/1.0/networks/yeapp1"}; !reflect.DeepEqual(first, want) {
		t.Fatalf("first ask read %v, want %v", first, want)
	}

	// Kept: the next ask reads Caddy and the names only (the gone one is looked for again, and not there).
	clock = clock.Add(time.Minute)
	incus.order = []string{"incusbr0", "yeapp1", "ens18", "yeapp2"}
	incus.networks["yeapp2"] = `{"managed":true,"config":{"ipv4.address":"10.99.0.5/30"}}`
	got := ask()
	if want := []string{"10.20.30.1", "10.99.0.1", "10.99.0.5"}; !reflect.DeepEqual(got.Shared, want) {
		t.Fatalf("after an install shared = %v, want %v", got.Shared, want)
	}
	if took, want := incus.took(), []string{"/1.0/instances/youeye-caddy/state", "/1.0/networks", "/1.0/networks/yeapp2"}; !reflect.DeepEqual(took, want) {
		t.Fatalf("second ask read %v, want %v", took, want)
	}

	// A network that cannot be read is left out, not kept, and read again at the next ask.
	incus.order = append(incus.order, "yeapp3")
	incus.networks["yeapp3"] = `{"managed":true,"config":{"ipv4.address":"10.99.0.13/30"}}`
	incus.failing = map[string]bool{"yeapp3": true}
	if got := ask(); !reflect.DeepEqual(got.Shared, []string{"10.20.30.1", "10.99.0.1", "10.99.0.5"}) || !got.Partial {
		t.Fatalf("unreadable network: %+v, want it left out and the answer partial", got)
	}
	incus.failing = nil
	if got := ask(); !reflect.DeepEqual(got.Shared, []string{"10.20.30.1", "10.99.0.1", "10.99.0.13", "10.99.0.5"}) || got.Partial {
		t.Fatalf("readable again: %+v", got)
	}
	incus.order = incus.order[:len(incus.order)-1]
	incus.took()

	// Removed from the list: gone from the roles.
	incus.order = []string{"incusbr0", "ens18", "yeapp2"}
	if got := ask(); !reflect.DeepEqual(got.Shared, []string{"10.20.30.1", "10.99.0.5"}) {
		t.Fatalf("after a removal shared = %v", got.Shared)
	}
	incus.took()

	// A bridge made again under its name with another subnet: its live address on the host counts at once (beside the kept one).
	live["yeapp2"] = []string{"10.99.0.9"}
	if got := ask(); !reflect.DeepEqual(got.Shared, []string{"10.20.30.1", "10.99.0.5", "10.99.0.9"}) {
		t.Fatalf("bridge made again: shared = %v", got.Shared)
	}
	if took, want := incus.took(), []string{"/1.0/instances/youeye-caddy/state", "/1.0/networks"}; !reflect.DeepEqual(took, want) {
		t.Fatalf("live addresses read %v, want %v", took, want)
	}
	delete(live, "yeapp2")

	// Kept too long: answered as kept, read again behind the answer.
	incus.networks["incusbr0"] = `{"managed":true,"config":{"ipv4.address":"10.20.31.1/24"}}`
	clock = clock.Add(identityNetworkKeep)
	if got := ask(); !reflect.DeepEqual(got.Shared, []string{"10.20.30.1", "10.99.0.5"}) {
		t.Fatalf("expired: shared = %v, want the kept answer", got.Shared)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		reader.mu.Lock()
		done := !reader.revalidating
		reader.mu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the read behind the answer did not end")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := ask(); !reflect.DeepEqual(got.Shared, []string{"10.20.31.1", "10.99.0.5"}) {
		t.Fatalf("after the read behind: shared = %v", got.Shared)
	}
}

func TestIdentityPeersWaitBoundedForNetworksNotReadBefore(t *testing.T) {
	release := make(chan struct{})
	incus := &fakePeerIncus{
		networks: map[string]string{
			"incusbr0": `{"managed":true,"config":{"ipv4.address":"10.20.30.1/24"}}`,
			"yeapp1":   `{"managed":true,"config":{"ipv4.address":"10.99.0.1/30"}}`,
		},
		order: []string{"incusbr0", "yeapp1"},
		slow:  map[string]chan struct{}{"yeapp1": release},
	}
	reader := newIdentityPeerReader(incus.query)
	reader.wait = 50 * time.Millisecond
	reader.hostAddresses = func([]string) map[string][]string { return nil }
	// The ask's own deadline ends when it answers; the slow read goes on past it.
	ctx, cancel := context.WithCancel(context.Background())
	started := time.Now()
	roles, err := reader.roles(ctx)
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("the ask waited %v for a slow network", waited)
	}
	if !roles.Partial || !reflect.DeepEqual(roles.Shared, []string{"10.20.30.1"}) {
		t.Fatalf("roles = %+v, want incusbr0 alone and partial", roles)
	}
	incus.took()

	// A second ask while it is still read does not read it again.
	if roles, err := reader.roles(context.Background()); err != nil || !roles.Partial {
		t.Fatalf("second ask: %+v, %v", roles, err)
	}
	for _, path := range incus.took() {
		if path == "/1.0/networks/yeapp1" {
			t.Fatal("read yeapp1 again while its first read was going on")
		}
	}

	// The read ends after the ask answered (its context cancelled): what it read is kept.
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for {
		reader.mu.Lock()
		_, kept := reader.kept["yeapp1"]
		reader.mu.Unlock()
		if kept {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the slow read was not kept")
		}
		time.Sleep(5 * time.Millisecond)
	}
	roles, err = reader.roles(context.Background())
	if err != nil || roles.Partial || !reflect.DeepEqual(roles.Shared, []string{"10.20.30.1", "10.99.0.1"}) {
		t.Fatalf("after the slow read: %+v, %v", roles, err)
	}
	if took, want := incus.took(), []string{"/1.0/instances/youeye-caddy/state", "/1.0/networks"}; !reflect.DeepEqual(took, want) {
		t.Fatalf("after the slow read the ask read %v, want %v", took, want)
	}
}

func TestIdentityDoorApps(t *testing.T) {
	root := t.TempDir()
	write := func(app, body string, mode os.FileMode) {
		dir := filepath.Join(root, "app-"+app)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "install.json"), []byte(body), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(filepath.Join(dir, "install.json"), mode); err != nil {
			t.Fatal(err)
		}
	}
	write("gate", `{"appId":"gate","containers":["app-gate"],"subdomain":"gate","domain":"box.example","forwardAuthEnabled":true,"secret":"x"}`, 0600)
	write("oidc", `{"appId":"oidc","containers":["app-oidc"],"subdomain":"oidc","domain":"box.example","forwardAuthEnabled":false}`, 0600)
	write("loose", `{"appId":"loose","containers":[],"subdomain":"loose","domain":"box.example","forwardAuthEnabled":true}`, 0644)
	write("other", `{"appId":"someone","containers":[],"subdomain":"x","domain":"box.example","forwardAuthEnabled":true}`, 0600)
	if err := os.MkdirAll(filepath.Join(root, "app-retained-only"), 0700); err != nil {
		t.Fatal(err)
	}
	w := doorRequest(t, testIdentityDoor(t, root), http.MethodGet, "/api/identity/apps")
	var got struct {
		Apps    []map[string]interface{} `json:"apps"`
		Damaged []string                 `json:"damaged"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	wantApps := []map[string]interface{}{{"appId": "gate", "subdomain": "gate", "domain": "box.example", "forwardAuthEnabled": true}}
	if !reflect.DeepEqual(got.Apps, wantApps) {
		t.Fatalf("apps = %v, want %v (no other field of the record)", got.Apps, wantApps)
	}
	if !reflect.DeepEqual(got.Damaged, []string{"loose", "other"}) {
		t.Fatalf("damaged = %v", got.Damaged)
	}
}

func TestIdentityDoorDatabasePause(t *testing.T) {
	w := doorRequest(t, testIdentityDoor(t, t.TempDir()), http.MethodGet, "/api/identity/database-pause")
	if strings.TrimSpace(w.Body.String()) != `{"paused":true}` {
		t.Fatalf("pause = %s", w.Body.String())
	}
}

func TestIdentityDoorListensRootOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "door", "spine.sock")
	s := &Server{}
	go func() { _ = s.listenIdentityDoor(path) }()
	var info os.FileInfo
	for i := 0; i < 200; i++ {
		if fi, err := os.Stat(path); err == nil && fi.Mode().Perm() == 0600 {
			info = fi
			break
		}
		waitBriefly()
	}
	if info == nil || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("door socket not served root-only at %s", path)
	}
	dir, err := os.Stat(filepath.Dir(path))
	if err != nil || dir.Mode().Perm() != 0700 {
		t.Fatalf("door folder mode = %v, %v", dir, err)
	}
}

func waitBriefly() { time.Sleep(10 * time.Millisecond) }

func TestIdentityDoorBrandingIsNameAndStyleOnly(t *testing.T) {
	w := doorRequest(t, testIdentityDoor(t, t.TempDir()), http.MethodGet, "/api/identity/branding")
	if got := strings.TrimSpace(w.Body.String()); got != `{"site_name":"Home","site_name_style":{"color":"#123456"}}` {
		t.Fatalf("branding = %s", got)
	}
	dashboard := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-UI-Bridge-Token") != "t0ken" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"site_name":"Home","site_name_style":{"color":"red"},"logo_upload_url":"x","secret":"y"}`))
	}))
	defer dashboard.Close()
	token := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(token, []byte("t0ken\n"), 0600); err != nil {
		t.Fatal(err)
	}
	b, err := dashboardBrandingFrom(context.Background(), token, dashboard.URL)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(b)
	if string(raw) != `{"site_name":"Home","site_name_style":{"color":"red"}}` {
		t.Fatalf("kept %s", raw)
	}
	if err := os.WriteFile(token, []byte("wrong"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := dashboardBrandingFrom(context.Background(), token, dashboard.URL); err == nil {
		t.Fatal("a refused token gave branding")
	}
}

func TestIdentityDoorAppLaunchPermissionsPassesOnlyTheConsentFields(t *testing.T) {
	door := testIdentityDoor(t, t.TempDir())
	w := httptest.NewRecorder()
	door.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/identity/app-launch-permissions",
		strings.NewReader(`{"appId":"gate","identityUserId":"u1","username":"ann","email":null,"grantPermissions":["profile:read"],"denyUnselected":true,"admin":true,"path":"/api/ui-bridge/users"}`)))
	want := `POST /api/ui-bridge/app-launch-permissions {"appId":"gate","identityUserId":"u1","username":"ann","email":null,"grantPermissions":["profile:read"],"denyUnselected":true}`
	if w.Code != http.StatusOK || w.Body.String() != want {
		t.Fatalf("door sent %d %s", w.Code, w.Body.String())
	}
	for _, body := range []string{`{}`, `{"appId":"gate"}`, `not json`} {
		w := httptest.NewRecorder()
		door.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/identity/app-launch-permissions", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", body, w.Code)
		}
	}
}
