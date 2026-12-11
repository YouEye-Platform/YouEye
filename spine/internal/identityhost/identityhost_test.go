package identityhost

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
)

// fakeIncus answers the incus commands the host runs, from instances and network rules in memory.
type fakeIncus struct {
	mu        sync.Mutex
	instances map[string]map[string]any // name -> {"status", "config", "devices"}
	acls      map[string]map[string]any
	calls     []string
	stdin     map[string][]byte
	fail      map[string]error // a call prefix that fails
}

func newFakeIncus() *fakeIncus {
	return &fakeIncus{instances: map[string]map[string]any{}, acls: map[string]map[string]any{}, stdin: map[string][]byte{}, fail: map[string]error{}}
}

func (f *fakeIncus) instance(name, status string, devices map[string]map[string]string) {
	f.instances[name] = map[string]any{"status": status, "config": map[string]string{}, "devices": devices}
}

func (f *fakeIncus) devices(name string) map[string]map[string]string {
	return f.instances[name]["devices"].(map[string]map[string]string)
}

func (f *fakeIncus) run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	line := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, line)
	for prefix, err := range f.fail {
		if strings.HasPrefix(line, prefix) {
			return nil, err
		}
	}
	if name != "incus" {
		return nil, fmt.Errorf("unexpected %s", name)
	}
	switch {
	case args[0] == "query" && len(args) == 2 && strings.HasPrefix(args[1], "/1.0/instances/"):
		instance, ok := f.instances[strings.TrimPrefix(args[1], "/1.0/instances/")]
		if !ok {
			return []byte("Error: Instance not found"), errors.New("exit status 1")
		}
		return json.Marshal(instance)
	case args[0] == "query" && len(args) == 2 && args[1] == "/1.0/network-acls?recursion=1":
		var out []map[string]any
		for _, acl := range f.acls {
			out = append(out, acl)
		}
		return json.Marshal(out)
	case args[0] == "query" && len(args) == 2 && strings.HasPrefix(args[1], "/1.0/network-acls/"):
		acl, ok := f.acls[strings.TrimPrefix(args[1], "/1.0/network-acls/")]
		if !ok {
			return []byte("Error: Network ACL not found"), errors.New("exit status 1")
		}
		return json.Marshal(acl)
	case args[0] == "query" && args[1] == "-X" && args[2] == "PUT":
		var body map[string]any
		if err := json.Unmarshal([]byte(args[5]), &body); err != nil {
			return nil, err
		}
		name := strings.TrimPrefix(args[3], "/1.0/network-acls/")
		body["name"] = name
		f.acls[name] = body
		return nil, nil
	case args[0] == "query" && args[1] == "-X" && args[2] == "POST":
		var body map[string]any
		if err := json.Unmarshal([]byte(args[5]), &body); err != nil {
			return nil, err
		}
		f.acls[body["name"].(string)] = body
		return nil, nil
	case args[0] == "init":
		f.instance(args[2], "Stopped", map[string]map[string]string{})
		for i := 3; i+1 < len(args); i += 2 {
			key, value, _ := strings.Cut(args[i+1], "=")
			f.instances[args[2]]["config"].(map[string]string)[key] = value
		}
		return nil, nil
	case args[0] == "start":
		f.instances[args[1]]["status"] = "Running"
		return nil, nil
	case args[0] == "stop":
		f.instances[args[1]]["status"] = "Stopped"
		return nil, nil
	case args[0] == "delete":
		delete(f.instances, args[1])
		return nil, nil
	case args[0] == "network" && args[1] == "acl" && args[2] == "delete":
		delete(f.acls, args[3])
		return nil, nil
	case args[0] == "config" && args[1] == "device":
		devices := f.devices(args[3])
		switch args[2] {
		case "remove":
			if _, ok := devices[args[4]]; !ok {
				return nil, errors.New("device not found")
			}
			delete(devices, args[4])
		case "add":
			if _, ok := devices[args[4]]; ok {
				return nil, errors.New("device exists")
			}
			dev := map[string]string{"type": args[5]}
			for _, kv := range args[6:] {
				key, value, _ := strings.Cut(kv, "=")
				dev[key] = value
			}
			devices[args[4]] = dev
		case "set", "override":
			dev, ok := devices[args[4]]
			if !ok {
				dev = map[string]string{}
				devices[args[4]] = dev
			}
			rest := args[5:]
			for i := 0; i < len(rest); i++ {
				if key, value, ok := strings.Cut(rest[i], "="); ok {
					dev[key] = value
				} else if i+1 < len(rest) {
					dev[rest[i]] = rest[i+1]
					i++
				}
			}
		}
		return nil, nil
	}
	return nil, fmt.Errorf("unexpected incus %s", strings.Join(args, " "))
}

func (f *fakeIncus) input(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	f.stdin[strings.Join(args, " ")] = stdin
	f.mu.Unlock()
	return f.run(ctx, name, args...)
}

var ips = map[string]string{"youeye-control": "10.9.0.12", "youeye-id": "10.9.0.18", "youeye-ui": "10.9.0.11", "youeye-postgres": "10.9.0.10", "youeye-caddy": "127.0.0.1"}

func testHost(f *fakeIncus) Host {
	return Host{
		Run: f.run, Input: f.input,
		Pipe: func(context.Context, []string, []string) error { return nil },
		IP: func(name string) (string, error) {
			if ip, ok := ips[name]; ok {
				return ip, nil
			}
			return "", fmt.Errorf("no address for %s", name)
		},
		HTTP: http.DefaultClient,
	}
}

// fakeCaddy serves a config with dials to YouEye ID and the Control Panel, honouring If-Match.
func fakeCaddy(t *testing.T, config string) (*httptest.Server, func() string) {
	t.Helper()
	var mu sync.Mutex
	current, version := config, 1
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		etag := fmt.Sprintf(`"/config/ %d"`, version)
		switch r.Method {
		case http.MethodGet:
			w.Header().Set("Etag", etag)
			_, _ = io.WriteString(w, current)
		case http.MethodPost:
			if r.Header.Get("If-Match") != etag {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			raw, _ := io.ReadAll(r.Body)
			current, version = string(raw), version+1
		}
	}))
	t.Cleanup(server.Close)
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(server.URL, "http://"))
	old := CaddyAdminPort
	CaddyAdminPort = port
	t.Cleanup(func() { CaddyAdminPort = old })
	return server, func() string { mu.Lock(); defer mu.Unlock(); return current }
}

const caddyConfig = `{"apps":{"http":{"servers":{"srv0":{"routes":[
 {"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"10.9.0.12:3000"}]}]},
 {"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"10.9.0.12:3001"}]}]},
 {"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"youeye-control.youeye:3001"}]}]},
 {"handle":[{"handler":"forward_auth","upstreams":[{"dial":"youeye-control:3001"}]}]},
 {"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"10.9.0.30:8080"}]}]}]}}}}}`

func appWorld(f *fakeIncus) {
	f.instance("youeye-control", "Running", map[string]map[string]string{
		"app-nextcloud-identity-proxy": {"type": "proxy", "nat": "true", "bind": "host", "listen": "tcp:10.60.1.1:3002", "connect": "tcp:10.9.0.12:3001"},
		"app-vault-identity-proxy":     {"type": "proxy", "nat": "true", "bind": "host", "listen": "tcp:10.60.2.1:3002", "connect": "tcp:10.9.0.12:3001"},
		"port3000":                     {"type": "proxy", "bind": "host", "listen": "tcp:127.0.0.1:3000", "connect": "tcp:127.0.0.1:3000"},
	})
	f.instance("youeye-id", "Running", map[string]map[string]string{})
	f.instance("youeye-ui", "Running", map[string]map[string]string{
		"identity-proxy": {"type": "proxy", "bind": "instance", "listen": "tcp:0.0.0.0:3002", "connect": "tcp:10.9.0.12:3001"},
	})
	f.instance("youeye-caddy", "Running", map[string]map[string]string{})
	f.acls["ye-app-nextcloud-egress"] = map[string]any{"name": "ye-app-nextcloud-egress", "description": "x", "config": map[string]string{}, "ingress": []any{},
		"egress": []any{
			map[string]any{"action": "allow", "protocol": "tcp", "destination": "10.9.0.11/32", "destination_port": "3000", "description": "UI bridge"},
			map[string]any{"action": "allow", "protocol": "tcp", "destination": "10.9.0.12/32", "destination_port": "3001", "description": "identity service"},
		}}
	f.acls["ye-app-weather-egress"] = map[string]any{"name": "ye-app-weather-egress", "description": "y", "config": map[string]string{}, "ingress": []any{},
		"egress": []any{map[string]any{"action": "allow", "protocol": "tcp", "destination": "10.9.0.11/32", "destination_port": "3000"}}}
}

func TestRouteMovesEveryWayInAndBackAgain(t *testing.T) {
	f := newFakeIncus()
	appWorld(f)
	_, config := fakeCaddy(t, caddyConfig)
	h := testHost(f)
	if err := h.Route(context.Background(), identityplace.Container); err != nil {
		t.Fatal(err)
	}
	got := config()
	for _, want := range []string{`"10.9.0.12:3000"`, `"10.9.0.30:8080"`} {
		if !strings.Contains(got, want) {
			t.Fatalf("Caddy lost %s: %s", want, got)
		}
	}
	if strings.Contains(got, "10.9.0.12:3001") || strings.Contains(got, "youeye-control") || strings.Count(got, `"10.9.0.18:3001"`) != 3 {
		t.Fatalf("Caddy's dials to YouEye ID did not all move: %s", got)
	}
	control, id := f.devices("youeye-control"), f.devices("youeye-id")
	if _, ok := control["app-nextcloud-identity-proxy"]; ok {
		t.Fatal("a doorway stayed on youeye-control")
	}
	if _, ok := control["port3000"]; !ok {
		t.Fatal("the Control Panel's own proxy was moved")
	}
	for _, name := range []string{"app-nextcloud-identity-proxy", "app-vault-identity-proxy"} {
		if d := id[name]; d["connect"] != "tcp:10.9.0.18:3001" || d["nat"] != "true" || !strings.HasPrefix(d["listen"], "tcp:10.60.") {
			t.Fatalf("doorway %s on youeye-id is %v", name, d)
		}
	}
	if f.devices("youeye-ui")["identity-proxy"]["connect"] != "tcp:10.9.0.18:3001" {
		t.Fatal("the dashboard's proxy still reaches the Control Panel")
	}
	raw, _ := json.Marshal(f.acls)
	if strings.Contains(string(raw), "10.9.0.12/32") || !strings.Contains(string(raw), "10.9.0.18/32") {
		t.Fatalf("app egress rules: %s", raw)
	}

	// Again: nothing left to change.
	before := len(f.calls)
	if err := h.Route(context.Background(), identityplace.Container); err != nil {
		t.Fatal(err)
	}
	for _, call := range f.calls[before:] {
		if strings.Contains(call, "device add") || strings.Contains(call, "device remove") || strings.Contains(call, "-X PUT") {
			t.Fatalf("a second route changed something: %s", call)
		}
	}

	// And back.
	if err := h.Route(context.Background(), identityplace.ControlContainer); err != nil {
		t.Fatal(err)
	}
	if got := config(); strings.Contains(got, "10.9.0.18") || strings.Count(got, `"10.9.0.12:3001"`) != 3 {
		t.Fatalf("Caddy did not come back: %s", got)
	}
	if len(f.devices("youeye-id")) != 0 || f.devices("youeye-control")["app-vault-identity-proxy"]["connect"] != "tcp:10.9.0.12:3001" {
		t.Fatalf("doorways did not come back: %v / %v", f.devices("youeye-id"), f.devices("youeye-control"))
	}
	if f.devices("youeye-ui")["identity-proxy"]["connect"] != "tcp:10.9.0.12:3001" {
		t.Fatal("the dashboard's proxy did not come back")
	}
	raw, _ = json.Marshal(f.acls)
	if strings.Contains(string(raw), "10.9.0.18/32") {
		t.Fatalf("app egress rules did not come back: %s", raw)
	}
}

func TestRouteRewritesTheSavedConfigOfAStoppedCaddy(t *testing.T) {
	f := newFakeIncus()
	appWorld(f)
	f.instances["youeye-caddy"]["status"] = "Stopped"
	dir := t.TempDir()
	old := CaddyAutosave
	CaddyAutosave = dir + "/autosave.json"
	t.Cleanup(func() { CaddyAutosave = old })
	if err := os.WriteFile(CaddyAutosave, []byte(caddyConfig), 0640); err != nil {
		t.Fatal(err)
	}
	h := testHost(f)
	h.HTTP = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("a stopped Caddy was asked")
		return nil, nil
	})}
	if err := h.Route(context.Background(), identityplace.Container); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(CaddyAutosave)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "10.9.0.12:3001") || strings.Count(string(raw), "10.9.0.18:3001") != 3 {
		t.Fatalf("saved config: %s", raw)
	}
	if info, _ := os.Stat(CaddyAutosave); info.Mode().Perm() != 0640 {
		t.Fatalf("mode changed to %v", info.Mode().Perm())
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestRouteTriesEveryPartAndNamesWhatFailed(t *testing.T) {
	f := newFakeIncus()
	appWorld(f)
	fakeCaddy(t, caddyConfig)
	f.fail["incus config device set youeye-ui"] = errors.New("refused")
	err := testHost(f).Route(context.Background(), identityplace.Container)
	if err == nil || !strings.Contains(err.Error(), "dashboard proxy") {
		t.Fatalf("error %v", err)
	}
	if _, ok := f.devices("youeye-id")["app-vault-identity-proxy"]; !ok {
		t.Fatal("the doorways were not moved after the dashboard failed")
	}
}

func TestDialReplacementsCoverBothContainersNames(t *testing.T) {
	r := DialReplacements("10.9.0.12", "10.9.0.18")
	for _, from := range []string{"youeye-control:3001", "youeye-control.youeye:3001", "youeye-control.incus:3001", "youeye-id:3001", "youeye-id.incus:3001", "10.9.0.12:3001"} {
		if r[from] != "10.9.0.18:3001" {
			t.Fatalf("%s -> %q", from, r[from])
		}
	}
	if _, ok := r["youeye-control:3000"]; ok {
		t.Fatal("the Control Panel's own port was mapped")
	}
}

// identityWorld gives the test its own folders and, with login, YouEye ID's database login.
func identityWorld(t *testing.T, login bool) string {
	t.Helper()
	root := t.TempDir()
	state, data, place := corepart.StateRoot, corepart.DataRoot, identityplace.DataRoot
	corepart.StateRoot, corepart.DataRoot, identityplace.DataRoot = filepath.Join(root, "state"), filepath.Join(root, "core"), filepath.Join(root, "data")
	t.Cleanup(func() { corepart.StateRoot, corepart.DataRoot, identityplace.DataRoot = state, data, place })
	if login {
		if err := os.MkdirAll(filepath.Join(identityplace.DataRoot, "postgres"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(identityplace.AppPasswordPath(identityplace.DataRoot), []byte("app-Pass_word-123\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func folderFile(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(corepart.IdentityEtc(), name))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// Before the Control Panel made YouEye ID's database there is no login to give it: nothing is written. Then its
// folder holds the login, the internal API's token and the Control Panel's address, and a session secret that stays.
func TestWriteFolderWaitsForTheLoginAndKeepsItsSecret(t *testing.T) {
	identityWorld(t, false)
	h := testHost(newFakeIncus())
	if _, err := h.WriteFolder(); err == nil || !strings.Contains(err.Error(), "not set up yet") {
		t.Fatalf("WriteFolder without the database login = %v", err)
	}
	if _, err := os.Stat(corepart.IdentityEtc()); !os.IsNotExist(err) {
		t.Fatalf("the folder was made before the login: %v", err)
	}
	identityWorld(t, true)
	// A secret YouEye ID already had stays: its sessions survive.
	old := strings.Repeat("A", 86) + "=="
	if err := os.MkdirAll(corepart.IdentityEtc(), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corepart.IdentityEtc(), "id.env"), []byte("JWT_SECRET="+old+"\nINCUS_SOCKET=/x\n"), 0600); err != nil {
		t.Fatal(err)
	}
	changed, err := h.WriteFolder()
	if err != nil || !changed {
		t.Fatalf("WriteFolder = %v, %v", changed, err)
	}
	env := folderFile(t, "id.env")
	parsed := corepart.ParseEnv([]byte(env))
	for key, want := range map[string]string{"JWT_SECRET": old, "IDENTITY_STANDALONE": "true", "SPINE_SOCKET": identityplace.DoorSocketInContainer, "PORT": "3001"} {
		if got, _ := parsed.Get(key); got != want {
			t.Fatalf("id.env %s = %q:\n%s", key, got, env)
		}
	}
	for _, never := range []string{"INCUS_", "HOST_IP", "TEST_ADMIN"} {
		if strings.Contains(env, never) {
			t.Fatalf("id.env has %s:\n%s", never, env)
		}
	}
	if url := folderFile(t, "database.url"); url != "postgresql://youeye_id_app:app-Pass_word-123@10.9.0.10:5432/youeye_id\n" {
		t.Fatalf("database url = %q", url)
	}
	if got := folderFile(t, "control-address"); got != "10.9.0.12\n" {
		t.Fatalf("control address = %q", got)
	}
	token, err := os.ReadFile(identityplace.ServiceTokenPath(identityplace.DataRoot))
	if err != nil || folderFile(t, "service-token") != strings.TrimSpace(string(token))+"\n" {
		t.Fatalf("token in the folder %q, in the data folder %q (%v)", folderFile(t, "service-token"), token, err)
	}
	for _, name := range []string{"id.env", "database.url", "service-token", "control-address"} {
		if info, err := os.Stat(filepath.Join(corepart.IdentityEtc(), name)); err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("%s: %v %v", name, info, err)
		}
	}
	// Again: nothing changes, so a running YouEye ID need not restart.
	if changed, err := h.WriteFolder(); err != nil || changed {
		t.Fatalf("second WriteFolder = %v, %v", changed, err)
	}
	// A secret that is not one is replaced.
	if err := os.WriteFile(filepath.Join(corepart.IdentityEtc(), "id.env"), []byte("JWT_SECRET=short\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.WriteFolder(); err != nil {
		t.Fatal(err)
	}
	if secret, _ := corepart.ParseEnv([]byte(folderFile(t, "id.env"))).Get("JWT_SECRET"); !validSecret(secret) {
		t.Fatalf("a short secret stayed:\n%s", folderFile(t, "id.env"))
	}
}

// youeye-id gets its folder, a run folder and Spine's narrow door, behind network rules that let in only YouEye
// ID's port and out only the database and the dashboard.
func TestSpecIsAClosedContainerWithOnlyItsFolderAndTheDoor(t *testing.T) {
	identityWorld(t, true)
	f := newFakeIncus()
	h := testHost(f)
	spec, err := h.Spec(context.Background(), corepart.Image{Fingerprint: "fp-1", Digest: "sha256:one"})
	if err != nil {
		t.Fatal(err)
	}
	if spec.Name != identityplace.Container || spec.IP != "10.9.0.18" || spec.NIC["security.acls"] != ACLName ||
		spec.NIC["security.acls.default.egress.action"] != "reject" || spec.NIC["security.acls.default.ingress.action"] != "reject" {
		t.Fatalf("spec %+v", spec)
	}
	if len(spec.Devices) != 3 {
		t.Fatalf("devices %v: only its folder, the run folder and the door", spec.Devices)
	}
	if etc := spec.Devices["youeye-etc"]; etc["source"] != corepart.IdentityEtc() || etc["readonly"] != "true" {
		t.Fatalf("folder %v", etc)
	}
	if door := spec.Devices[DoorDevice]; door["connect"] != "unix:"+identityplace.DoorSocket || door["bind"] != "container" || door["mode"] != "0600" {
		t.Fatalf("door %v", door)
	}
	raw, _ := json.Marshal(spec)
	for _, never := range []string{"incus-client", "youeye-socket", `"/var/lib/youeye"`, "youeye.sock"} {
		if strings.Contains(string(raw), never) {
			t.Fatalf("youeye-id got host access (%s): %s", never, raw)
		}
	}
	acl, _ := json.Marshal(f.acls[ACLName])
	for _, want := range []string{`"destination":"10.9.0.10/32","destination_port":"5432"`, `"destination":"10.9.0.11/32","destination_port":"3000"`, `"destination_port":"3001"`} {
		if !strings.Contains(string(acl), want) {
			t.Fatalf("ACL %s lacks %s", acl, want)
		}
	}
	if strings.Count(string(acl), `"action":"allow"`) != 3 {
		t.Fatalf("ACL allows more than its three rules: %s", acl)
	}
	// Made, it is unprivileged and starts on its own.
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	if err := incus.Parts().Create(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	made := incus.Instance(identityplace.Container)
	if made.Status != "Running" || made.Config["security.privileged"] != "false" || made.Config["boot.autorestart"] != "true" || made.Config[corepart.KeyImage] != "sha256:one" {
		t.Fatalf("youeye-id %+v", made)
	}
}

// keysAt answers YouEye ID's signing keys at the addresses where serving is true; anything else (Caddy) goes on.
func keysAt(serving map[string]bool) *http.Client {
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		host, _, _ := net.SplitHostPort(r.URL.Host)
		if r.URL.Path != "/oauth/jwks" {
			return http.DefaultTransport.RoundTrip(r)
		}
		if !serving[host] {
			return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"keys":[{"n":"a","e":"AQAB"}]}`)), Header: http.Header{}}, nil
	})}
}

func TestReadyWaitsForTheSigningKeysOfYouEyeID(t *testing.T) {
	serving := map[string]bool{"10.9.0.12": true}
	h := testHost(newFakeIncus())
	h.HTTP = keysAt(serving)
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if err := h.Ready(ctx); err == nil || !strings.Contains(err.Error(), "did not become ready") {
		t.Fatalf("keys only beside the Control Panel: %v", err)
	}
	serving["10.9.0.18"] = true
	if err := h.Ready(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// installWorld is a box with every route on the Control Panel, YouEye ID's login made and its keys served.
func installWorld(t *testing.T) (Host, *coreparttest.API, *fakeIncus, func() string) {
	t.Helper()
	identityWorld(t, true)
	f := newFakeIncus()
	appWorld(f)
	_, config := fakeCaddy(t, caddyConfig)
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	incus.AddImage("fp-2")
	h := testHost(f)
	h.Parts = incus.Parts()
	h.HTTP = keysAt(map[string]bool{"10.9.0.18": true})
	return h, incus, f, config
}

func TestInstallMakesYouEyeIDAndMovesEveryRoute(t *testing.T) {
	h, incus, f, config := installWorld(t)
	ctx := context.Background()
	if err := h.Install(ctx, corepart.Image{Fingerprint: "fp-1", Digest: "sha256:one"}); err != nil {
		t.Fatal(err)
	}
	if id := incus.Instance(identityplace.Container); id == nil || id.Status != "Running" || id.Config[corepart.KeyImage] != "sha256:one" {
		t.Fatalf("youeye-id %+v", id)
	}
	if got := config(); strings.Contains(got, "10.9.0.12:3001") || strings.Count(got, `"10.9.0.18:3001"`) != 3 {
		t.Fatalf("Caddy still dials the Control Panel for YouEye ID: %s", got)
	}
	if _, ok := f.devices("youeye-id")["app-vault-identity-proxy"]; !ok {
		t.Fatal("the apps' doorways were not moved")
	}

	// The same image again with nothing new: it is only started (a stopped one) and not restarted.
	incus.Calls = nil
	if err := h.Install(ctx, corepart.Image{Fingerprint: "fp-1", Digest: "sha256:one"}); err != nil {
		t.Fatal(err)
	}
	if len(incus.Calls) != 0 {
		t.Fatalf("a second Install with nothing new changed youeye-id: %v", incus.Calls)
	}
	// A new folder (another service token, here a moved Control Panel) restarts it to read it.
	ips["youeye-control"] = "10.9.0.13"
	t.Cleanup(func() { ips["youeye-control"] = "10.9.0.12" })
	if err := h.Install(ctx, corepart.Image{Fingerprint: "fp-1", Digest: "sha256:one"}); err != nil {
		t.Fatal(err)
	}
	if strings.Join(incus.Calls, ",") != "PUT /1.0/instances/youeye-id/state,PUT /1.0/instances/youeye-id/state" {
		t.Fatalf("a new folder did not restart youeye-id: %v", incus.Calls)
	}
}

func TestInstallReplacesAnotherImageAndGoesBackWhenItDoesNotAnswer(t *testing.T) {
	h, incus, _, _ := installWorld(t)
	ctx := context.Background()
	if err := h.Install(ctx, corepart.Image{Fingerprint: "fp-1", Digest: "sha256:one"}); err != nil {
		t.Fatal(err)
	}
	// The new image's YouEye ID never serves its keys: the old container comes back and keeps running.
	h.HTTP = keysAt(map[string]bool{})
	short, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	if err := h.Install(short, corepart.Image{Fingerprint: "fp-2", Digest: "sha256:two"}); err == nil {
		t.Fatal("a YouEye ID that never answered was accepted")
	}
	if names := strings.Join(incus.Names(), ","); names != "youeye-id" {
		t.Fatalf("containers after the way back: %s", names)
	}
	if id := incus.Instance(identityplace.Container); id.Status != "Running" || id.Config[corepart.KeyImage] != "sha256:one" ||
		id.Devices["eth0"]["ipv4.address"] != "10.9.0.18" || id.Config["boot.autostart"] != "true" {
		t.Fatalf("youeye-id after the way back %+v", id)
	}
	// It answers: replaced, the old one and its image gone.
	h.HTTP = keysAt(map[string]bool{"10.9.0.18": true})
	if err := h.Install(ctx, corepart.Image{Fingerprint: "fp-2", Digest: "sha256:two"}); err != nil {
		t.Fatal(err)
	}
	if names := strings.Join(incus.Names(), ","); names != "youeye-id" {
		t.Fatalf("containers after the replacement: %s", names)
	}
	if id := incus.Instance(identityplace.Container); id.Status != "Running" || id.Config[corepart.KeyImage] != "sha256:two" {
		t.Fatalf("youeye-id after the replacement %+v", id)
	}
	if _, kept := incus.Images["fp-1"]; kept {
		t.Fatal("the old image stayed after the commit")
	}
}
