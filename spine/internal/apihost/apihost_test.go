package apihost

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
)

var addresses = map[string]string{
	"youeye-caddy": "10.0.0.13", "youeye-ui": "10.0.0.15", "youeye-id": "10.0.0.18", "youeye-api": "10.0.0.19",
	"youeye-control": "10.0.0.16",
}

// fakeACLs answers the incus queries for the network rules and the bridge.
type fakeACLs struct {
	mu    sync.Mutex
	acls  map[string]map[string]any
	calls []string
}

func (f *fakeACLs) run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, name+" "+strings.Join(args, " "))
	if name != "incus" || args[0] != "query" {
		return nil, fmt.Errorf("unexpected %s %v", name, args)
	}
	switch {
	case len(args) == 2 && args[1] == "/1.0/networks/incusbr0":
		return []byte(`{"config":{"ipv4.address":"10.0.0.1/24"}}`), nil
	case len(args) == 2 && strings.HasPrefix(args[1], "/1.0/network-acls/"):
		acl, ok := f.acls[strings.TrimPrefix(args[1], "/1.0/network-acls/")]
		if !ok {
			return nil, errors.New("not found")
		}
		return json.Marshal(acl)
	case len(args) == 6 && args[1] == "-X" && args[2] == "POST" && args[3] == "/1.0/network-acls":
		var acl map[string]any
		if err := json.Unmarshal([]byte(args[5]), &acl); err != nil {
			return nil, err
		}
		f.acls[acl["name"].(string)] = acl
		return nil, nil
	case len(args) == 6 && args[1] == "-X" && args[2] == "PUT":
		var acl map[string]any
		if err := json.Unmarshal([]byte(args[5]), &acl); err != nil {
			return nil, err
		}
		f.acls[strings.TrimPrefix(args[3], "/1.0/network-acls/")] = acl
		return nil, nil
	}
	return nil, fmt.Errorf("unexpected incus %v", args)
}

func (f *fakeACLs) writes() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, call := range f.calls {
		if strings.Contains(call, " -X ") {
			n++
		}
	}
	return n
}

// health answers youeye-api's health check: 204 while healthy is true.
type health struct {
	mu      sync.Mutex
	healthy bool
	asked   int
	// answered runs after each healthy answer.
	answered func()
}

func (h *health) RoundTrip(r *http.Request) (*http.Response, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.asked++
	if r.URL.String() != "http://10.0.0.19:3005/healthz" {
		return nil, fmt.Errorf("unexpected %s", r.URL)
	}
	status := http.StatusServiceUnavailable
	if h.healthy {
		status = http.StatusNoContent
		if h.answered != nil {
			defer h.answered()
		}
	}
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
}

type fixture struct {
	incus  *coreparttest.API
	acls   *fakeACLs
	health *health
	host   Host
	root   string
	apps   AppNetworks
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	savedState, savedStatus, savedLock := corepart.StateRoot, StatusPath, LockPath
	corepart.StateRoot = filepath.Join(root, "state")
	LockPath = filepath.Join(root, "run", "youeye-api.lock")
	t.Cleanup(func() { corepart.StateRoot, StatusPath, LockPath = savedState, savedStatus, savedLock })
	f := &fixture{incus: coreparttest.New(), acls: &fakeACLs{acls: map[string]map[string]any{}}, health: &health{healthy: true}, root: root,
		apps: AppNetworks{Subnets: []string{"10.76.0.0/27", "10.76.0.32/27"}, Gateways: []string{"10.76.0.1/32", "10.76.0.33/32"}}}
	if err := os.MkdirAll(filepath.Join(root, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	f.host = Host{
		Parts: f.incus.Parts(),
		IP: func(name string) (string, error) {
			if ip, ok := addresses[name]; ok {
				return ip, nil
			}
			return "", fmt.Errorf("no address for %s", name)
		},
		Run:    f.acls.run,
		HTTP:   &http.Client{Transport: f.health},
		APIEtc: corepart.APIEtc(), IdentityEtc: filepath.Join(root, "id"), UIEtc: filepath.Join(root, "ui"),
		ControlEtc: filepath.Join(root, "control"),
		Vault:      filepath.Join(root, "data", "vault"), AppNetworks: func() AppNetworks { return f.apps },
		ReadyWait: 1500 * time.Millisecond,
	}
	StatusPath = filepath.Join(root, "run", "youeye-api.json")
	return f
}

// identity makes youeye-id from image (its fingerprint; its digest is "sha256:<fingerprint>").
func (f *fixture) identity(t *testing.T, image string) {
	t.Helper()
	f.incus.AddImage(image)
	spec := corepart.Spec{Name: corepart.Identity, Fingerprint: image, Digest: "sha256:" + image, IP: addresses["youeye-id"], Command: "node server.js"}
	ctx := context.Background()
	if f.incus.Instance(corepart.Identity) == nil {
		if err := f.incus.Parts().Create(ctx, spec); err != nil {
			t.Fatal(err)
		}
		return
	}
	if err := f.incus.Parts().Replace(ctx, spec); err != nil {
		t.Fatal(err)
	}
	if err := f.incus.Parts().Commit(ctx, corepart.Identity); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(raw))
}

func TestNoYouEyeIDMakesNothing(t *testing.T) {
	f := newFixture(t)
	outcome, err := f.host.Ensure(context.Background())
	if err != nil || outcome != Absent {
		t.Fatalf("Ensure = %q, %v; want absent", outcome, err)
	}
	if names := f.incus.Names(); len(names) != 0 {
		t.Fatalf("containers %v", names)
	}
	if _, err := os.Stat(f.host.APIEtc); !os.IsNotExist(err) {
		t.Fatalf("folder written without youeye-id: %v", err)
	}
}

func TestMadeFromYouEyeIDsImageWithItsOwnFolderAndRules(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	outcome, err := f.host.Ensure(context.Background())
	if err != nil || outcome != Running {
		t.Fatalf("Ensure = %q, %v", outcome, err)
	}
	api := f.incus.Instance(corepart.AgentServer)
	if api == nil || api.Status != "Running" {
		t.Fatalf("youeye-api: %+v", api)
	}
	if api.Config["volatile.base_image"] != "cp1" || api.Config[corepart.KeyImage] != "sha256:cp1" {
		t.Fatalf("image: %v", api.Config)
	}
	if api.Config["oci.entrypoint"] != "/opt/app/.youeye-runtime/youeye-api serve --config /etc/youeye-api/api.env" {
		t.Fatalf("command %q", api.Config["oci.entrypoint"])
	}
	// Its own folder and the app keys, read-only: no Incus certificate, no Spine socket, no other data.
	for name, device := range api.Devices {
		switch name {
		case "eth0":
			if device["ipv4.address"] != "10.0.0.19" || device["security.acls"] != ACLName ||
				device["security.acls.default.ingress.action"] != "reject" || device["security.acls.default.egress.action"] != "reject" {
				t.Fatalf("eth0 %v", device)
			}
		case "youeye-etc":
			if device["source"] != corepart.APIEtc() || device["path"] != "/etc/youeye-api" || device["readonly"] != "true" {
				t.Fatalf("folder %v", device)
			}
		case "youeye-vault":
			if device["source"] != f.host.Vault || device["path"] != "/var/lib/youeye-api/vault" || device["readonly"] != "true" {
				t.Fatalf("vault %v", device)
			}
		default:
			t.Fatalf("unexpected device %s: %v", name, device)
		}
	}

	hex64 := regexp.MustCompile(`^[0-9a-f]{64}$`)
	identityKey, uiKey := read(t, filepath.Join(f.host.APIEtc, "identity-token")), read(t, filepath.Join(f.host.APIEtc, "ui-token"))
	controlKey := read(t, filepath.Join(f.host.APIEtc, "control-token"))
	if !hex64.MatchString(identityKey) || !hex64.MatchString(uiKey) || !hex64.MatchString(controlKey) ||
		identityKey == uiKey || controlKey == identityKey || controlKey == uiKey {
		t.Fatal("keys are not three separate 64-hex keys")
	}
	if read(t, filepath.Join(f.host.IdentityEtc, "api-token")) != identityKey || read(t, filepath.Join(f.host.UIEtc, "agent-bridge-token")) != uiKey {
		t.Fatal("YouEye ID's or the dashboard's copy differs")
	}
	if read(t, filepath.Join(f.host.ControlEtc, "agent-door-token")) != controlKey {
		t.Fatal("the Control Panel's copy differs")
	}
	if read(t, filepath.Join(f.host.IdentityEtc, "api-address")) != "10.0.0.19" {
		t.Fatal("api-address")
	}
	env, err := corepart.ReadEnv(filepath.Join(f.host.APIEtc, "api.env"))
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"LISTEN": ":3005", "IDENTITY_URL": "http://10.0.0.18:3001", "UI_URL": "http://10.0.0.15:3000",
		"IDENTITY_TOKEN_FILE": "/etc/youeye-api/identity-token", "UI_TOKEN_FILE": "/etc/youeye-api/ui-token",
		"CONTROL_URL": "http://10.0.0.16:3000", "CONTROL_TOKEN_FILE": "/etc/youeye-api/control-token"} {
		if got, _ := env.Get(name); got != want {
			t.Fatalf("%s = %q, want %q", name, got, want)
		}
	}
	for _, secret := range []string{identityKey, uiKey, controlKey} {
		if raw, _ := os.ReadFile(filepath.Join(f.host.APIEtc, "api.env")); strings.Contains(string(raw), secret) {
			t.Fatal("a key is in the env file")
		}
	}

	acl := f.acls.acls[ACLName]
	raw, _ := json.Marshal(acl)
	for _, want := range []string{`"source":"10.0.0.13/32"`, `"source":"10.0.0.1/32"`, `"destination":"10.0.0.18/32","destination_port":"3001"`,
		`"destination":"10.0.0.15/32","destination_port":"3000"`, `"destination":"10.0.0.16/32","destination_port":"3000"`,
		`"action":"allow","description":"apps, as the person","destination":"10.76.0.0/27,10.76.0.32/27"`,
		`"action":"reject","description":"never the host, on an app network","destination":"10.76.0.1/32,10.76.0.33/32"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("rules lack %s: %s", want, raw)
		}
	}
	// The Control Panel only at its one port (the agent door), and nothing else of the bridge.
	if strings.Count(string(raw), "10.0.0.16") != 1 {
		t.Fatalf("rules reach the Control Panel more than at its door: %s", raw)
	}

	// Again: nothing to do, nothing written, the same keys.
	calls, writes := len(f.incus.Calls), f.acls.writes()
	if outcome, err := f.host.Ensure(context.Background()); err != nil || outcome != Running {
		t.Fatalf("second Ensure = %q, %v", outcome, err)
	}
	if len(f.incus.Calls) != calls || f.acls.writes() != writes {
		t.Fatalf("a settled Ensure changed something: %v", f.incus.Calls[calls:])
	}
	if read(t, filepath.Join(f.host.APIEtc, "identity-token")) != identityKey {
		t.Fatal("the key changed")
	}
}

func TestAppNetworks(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ipam.json")
	if got := ReadAppNetworks(path); len(got.Subnets)+len(got.Gateways) != 0 {
		t.Fatalf("no record: %v", got)
	}
	record := `{"schema":"youeye.app-network-ipam/1","allocationPrefix":27,"pools":["10.76.0.0/16"],"leases":[
		{"appId":"wiki","cidr":"10.76.0.32/27","gateway":"10.76.0.33","state":"active"},
		{"appId":"notes","cidr":" 10.76.0.0/27","gateway":"10.76.0.1","state":"active"},
		{"appId":"new","cidr":"10.76.0.64/27","gateway":"10.76.0.65","state":"reserved"},
		{"appId":"twice","cidr":"10.76.0.64/27","gateway":"10.76.0.65","state":"cleanup_pending"},
		{"appId":"public","cidr":"8.8.8.0/24","gateway":"8.8.8.1","state":"active"},
		{"appId":"wide","cidr":"172.16.0.0/8","gateway":"172.16.0.1","state":"active"},
		{"appId":"over","cidr":"192.168.0.0/15","gateway":"192.168.0.1","state":"active"},
		{"appId":"six","cidr":"fd00::/64","gateway":"fd00::1","state":"active"},
		{"appId":"elsewhere","cidr":"10.76.0.96/27","gateway":"10.0.0.18","state":"active"},
		{"appId":"bad","cidr":"bad","gateway":"bad","state":"active"}]}`
	if err := os.WriteFile(path, []byte(record), 0o600); err != nil {
		t.Fatal(err)
	}
	got := ReadAppNetworks(path)
	if subnets := strings.Join(got.Subnets, ","); subnets != "10.76.0.0/27,10.76.0.32/27,10.76.0.64/27" {
		t.Fatalf("subnets %s", subnets)
	}
	// The gateways of the networks allowed; one outside its own network (YouEye ID's address) is never refused.
	if gateways := strings.Join(got.Gateways, ","); gateways != "10.76.0.1/32,10.76.0.33/32,10.76.0.65/32" {
		t.Fatalf("gateways %s", gateways)
	}
	if err := os.WriteFile(path, []byte(`{"leases":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ReadAppNetworks(path); len(got.Subnets)+len(got.Gateways) != 0 {
		t.Fatalf("unreadable record: %v", got)
	}
}

func TestTheVaultFolderIsTheControlPanelsWhenMade(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to give the folder an owner")
	}
	f := newFixture(t)
	f.identity(t, "cp1")
	data := filepath.Dir(f.host.Vault)
	if err := os.Chown(data, 1000, 1000); err != nil {
		t.Fatal(err)
	}
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(f.host.Vault)
	if err != nil {
		t.Fatal(err)
	}
	owner := info.Sys().(*syscall.Stat_t)
	if info.Mode().Perm() != 0o700 || owner.Uid != 1000 || owner.Gid != 1000 {
		t.Fatalf("vault %v %d:%d", info.Mode(), owner.Uid, owner.Gid)
	}
	// One the Control Panel made is left as it is.
	if err := os.Chown(f.host.Vault, 1001, 1001); err != nil {
		t.Fatal(err)
	}
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	if info, _ := os.Stat(f.host.Vault); info.Sys().(*syscall.Stat_t).Uid != 1001 {
		t.Fatal("an existing vault folder was changed")
	}
}

func TestOneMadeBeforeTheVaultIsMadeAgain(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	ip := addresses[corepart.AgentServer]
	old := corepart.APISpec(corepart.Image{Fingerprint: "cp1", Digest: "sha256:cp1"}, ip, ACLName)
	delete(old.Devices, "youeye-vault")
	if err := corepart.EnsureFolders(old); err != nil {
		t.Fatal(err)
	}
	if err := f.incus.Parts().Create(context.Background(), old); err != nil {
		t.Fatal(err)
	}
	if outcome, err := f.host.Ensure(context.Background()); err != nil || outcome != Running {
		t.Fatalf("Ensure = %q, %v", outcome, err)
	}
	api := f.incus.Instance(corepart.AgentServer)
	if api.Devices["youeye-vault"]["source"] != f.host.Vault || api.Status != "Running" || api.Config[corepart.KeyImage] != "sha256:cp1" {
		t.Fatalf("youeye-api %+v", api)
	}
	if f.incus.Instance(corepart.AgentServer+corepart.PreviousSuffix) != nil {
		t.Fatal("the replacement was not committed")
	}
}

func TestNewAppNetworksAreWrittenIntoTheRules(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.apps = AppNetworks{Subnets: []string{"10.76.0.0/27", "10.76.0.96/27"}, Gateways: []string{"10.76.0.1/32", "10.76.0.97/32"}}
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(f.acls.acls[ACLName])
	if !strings.Contains(string(raw), `"destination":"10.76.0.0/27,10.76.0.96/27"`) || !strings.Contains(string(raw), `"destination":"10.76.0.1/32,10.76.0.97/32"`) {
		t.Fatalf("new app network not in the rules: %s", raw)
	}
	// No app network: no app is reached, and no empty rule is written.
	f.apps = AppNetworks{}
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	raw, _ = json.Marshal(f.acls.acls[ACLName])
	if strings.Contains(string(raw), "apps, as the person") || strings.Contains(string(raw), "on an app network") {
		t.Fatalf("rules without app networks: %s", raw)
	}
}

func TestStoppedOneStartsAndChangedRulesAreWritten(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := f.incus.Parts().Stop(context.Background(), corepart.AgentServer); err != nil {
		t.Fatal(err)
	}
	f.acls.acls[ACLName]["egress"] = []any{}
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.incus.Instance(corepart.AgentServer).Status != "Running" {
		t.Fatal("not started")
	}
	raw, _ := json.Marshal(f.acls.acls[ACLName])
	if !strings.Contains(string(raw), "10.0.0.18/32") {
		t.Fatalf("rules not written back: %s", raw)
	}
}

func TestFollowsYouEyeIDToANewImage(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.identity(t, "cp2")
	if outcome, err := f.host.Ensure(context.Background()); err != nil || outcome != Running {
		t.Fatalf("Ensure = %q, %v", outcome, err)
	}
	api := f.incus.Instance(corepart.AgentServer)
	if api.Config[corepart.KeyImage] != "sha256:cp2" || api.Status != "Running" {
		t.Fatalf("youeye-api: %v %s", api.Config, api.Status)
	}
	if f.incus.Instance(corepart.AgentServer+corepart.PreviousSuffix) != nil {
		t.Fatal("the replaced one stays")
	}
	if _, ok := f.incus.Images["cp1"]; ok {
		t.Fatal("the image no container uses stays")
	}
}

// endingAPI is Incus as the socket is: a call on an ended context fails.
type endingAPI struct{ corepart.API }

func (a endingAPI) Get(ctx context.Context, path string, into any) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	return a.API.Get(ctx, path, into)
}

func (a endingAPI) Do(ctx context.Context, method, path string, body any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return a.API.Do(ctx, method, path, body)
}

// The time running out just after the new one answered (HoldLimit) still ends the replacement: it is kept, never left
// half done for the next Ensure to undo.
func TestAReplacementThatAnsweredIsKeptWhenTimeRunsOut(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.identity(t, "cp2")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f.host.Parts = corepart.Parts{API: endingAPI{f.incus}}
	f.health.answered = cancel
	if outcome, err := f.host.Ensure(ctx); err != nil || outcome != Running {
		t.Fatalf("Ensure = %q, %v", outcome, err)
	}
	f.health.answered = nil
	if f.incus.Instance(corepart.AgentServer+corepart.PreviousSuffix) != nil {
		t.Fatal("the replacement was left half done")
	}
	if pending, err := f.host.Parts.Pending(context.Background(), corepart.AgentServer); err != nil || pending {
		t.Fatalf("pending = %v, %v", pending, err)
	}
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.incus.Instance(corepart.AgentServer).Config[corepart.KeyImage] != "sha256:cp2" {
		t.Fatal("the next Ensure undid it")
	}
}

func TestAFailedReplacementGivesTheOldOneBack(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.identity(t, "cp2")
	f.health.healthy = false
	if _, err := f.host.Ensure(context.Background()); err == nil || !strings.Contains(err.Error(), "did not answer") {
		t.Fatalf("Ensure error = %v", err)
	}
	api := f.incus.Instance(corepart.AgentServer)
	if api == nil || api.Config[corepart.KeyImage] != "sha256:cp1" || api.Status != "Running" {
		t.Fatalf("the old one is not back: %+v", api)
	}
	if f.incus.Instance(corepart.AgentServer+corepart.PreviousSuffix) != nil {
		t.Fatal("a -previous stays")
	}
	// The next try succeeds once it answers.
	f.health.healthy = true
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.incus.Instance(corepart.AgentServer).Config[corepart.KeyImage] != "sha256:cp2" {
		t.Fatal("not replaced on the next try")
	}
}

func TestWaitsWhileYouEyeIDIsReplaced(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	f.incus.AddImage("cp2")
	if err := f.incus.Parts().Replace(context.Background(), corepart.Spec{Name: corepart.Identity, Fingerprint: "cp2", Digest: "sha256:cp2",
		IP: addresses["youeye-id"], Command: "node server.js"}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.host.Ensure(context.Background()); !errors.Is(err, ErrBusy) {
		t.Fatalf("Ensure error = %v, want ErrBusy", err)
	}
	if f.incus.Instance(corepart.AgentServer) != nil {
		t.Fatal("made while youeye-id is being replaced")
	}
}

// A `youeye core try` keeps the release's youeye-id beside the tried one until --keep or --undo: youeye-api follows
// the tried image once the try itself has finished, not while it runs.
func TestFollowsATriedYouEyeIDOnceTheTryEnds(t *testing.T) {
	f := newFixture(t)
	savedLock := corepart.TryLockPath
	corepart.TryLockPath = filepath.Join(f.root, "try.lock")
	t.Cleanup(func() { corepart.TryLockPath = savedLock })
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.incus.AddImage("cp2")
	if err := f.incus.Parts().Replace(context.Background(), corepart.Spec{Name: corepart.Identity, Fingerprint: "cp2", Digest: "sha256:cp2",
		IP: addresses["youeye-id"], Command: "node server.js", Config: map[string]string{corepart.KeyTry: "true"}}); err != nil {
		t.Fatal(err)
	}
	release, err := corepart.LockTry()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.host.Ensure(context.Background()); !errors.Is(err, ErrBusy) {
		release()
		t.Fatalf("Ensure while the try runs = %v, want ErrBusy", err)
	}
	release()
	if outcome, err := f.host.Ensure(context.Background()); err != nil || outcome != Running {
		t.Fatalf("Ensure after the try = %q, %v", outcome, err)
	}
	if api := f.incus.Instance(corepart.AgentServer); api.Config[corepart.KeyImage] != "sha256:cp2" {
		t.Fatalf("youeye-api runs %s, want the tried image", api.Config[corepart.KeyImage])
	}
}

// An install's step and Spine's loop (two processes) never change youeye-api at once: the second waits.
func TestOneEnsureAtATime(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	unlock, err := lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	if _, err := f.host.Ensure(ctx); err == nil || !strings.Contains(err.Error(), "still running") {
		unlock()
		t.Fatalf("Ensure while another holds the lock = %v", err)
	}
	if f.incus.Instance(corepart.AgentServer) != nil {
		unlock()
		t.Fatal("made while another change runs")
	}
	unlock()
	if outcome, err := f.host.Ensure(context.Background()); err != nil || outcome != Running {
		t.Fatalf("Ensure after = %q, %v", outcome, err)
	}
}

func TestStatus(t *testing.T) {
	newFixture(t)
	statusMu.Lock()
	current = Status{}
	statusMu.Unlock()
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	Record("", nil, true, now)
	if s := CurrentStatus(); s.State != StateStarting {
		t.Fatalf("busy before the first = %+v", s)
	}
	Record("", errors.New("youeye-api did not answer"), false, now.Add(time.Minute))
	if s := CurrentStatus(); s.State != StateRetrying || s.Error != "youeye-api did not answer" || !s.Since.Equal(now.Add(time.Minute)) {
		t.Fatalf("failed = %+v", s)
	}
	Record("", nil, true, now.Add(2*time.Minute))
	if s := CurrentStatus(); s.State != StateRetrying {
		t.Fatalf("busy kept %+v", s)
	}
	Record(Running, nil, false, now.Add(3*time.Minute))
	Record(Running, nil, false, now.Add(4*time.Minute))
	if s := CurrentStatus(); s.State != StateRunning || !s.Since.Equal(now.Add(3*time.Minute)) {
		t.Fatalf("running = %+v", s)
	}
	// Another process (youeye doctor) reads the saved one.
	statusMu.Lock()
	current = Status{}
	statusMu.Unlock()
	if s := CurrentStatus(); s.State != StateRunning {
		t.Fatalf("saved = %+v", s)
	}
}

func TestLoopWaitsOutAnUpdate(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	statusMu.Lock()
	current = Status{}
	statusMu.Unlock()
	held := errors.New("held")
	admits := 0
	ctx, cancel := context.WithCancel(context.Background())
	admit := func() (func(), error) {
		admits++
		if admits == 1 {
			return nil, held
		}
		if admits == 2 {
			return func() { cancel() }, nil
		}
		return nil, held
	}
	Loop(ctx, f.host, admit, func(err error) bool { return errors.Is(err, held) }, time.Millisecond, time.Millisecond, time.Millisecond)
	if f.incus.Instance(corepart.AgentServer) == nil || CurrentStatus().State != StateRunning {
		t.Fatalf("not made after the hold: %+v", CurrentStatus())
	}
}

// A youeye-api that never answers does not keep the platform's admission: the Ensure ends at HoldLimit, the old one
// comes back, and the admission is released (a System update waits 60 s for it).
func TestLoopReleasesTheAdmissionInTime(t *testing.T) {
	f := newFixture(t)
	f.identity(t, "cp1")
	if _, err := f.host.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.identity(t, "cp2")
	f.health.healthy = false
	f.host.ReadyWait = time.Hour
	savedHold := HoldLimit
	HoldLimit = 300 * time.Millisecond
	t.Cleanup(func() { HoldLimit = savedHold })
	var held time.Duration
	ctx, cancel := context.WithCancel(context.Background())
	admit := func() (func(), error) {
		start := time.Now()
		return func() { held = time.Since(start); cancel() }, nil
	}
	Loop(ctx, f.host, admit, func(error) bool { return false }, time.Millisecond, time.Hour, time.Hour)
	if held == 0 || held > 2*time.Second {
		t.Fatalf("the admission was held %v", held)
	}
	if api := f.incus.Instance(corepart.AgentServer); api == nil || api.Config[corepart.KeyImage] != "sha256:cp1" || api.Status != "Running" {
		t.Fatalf("the old one is not back after the cut: %+v", api)
	}
	if CurrentStatus().State != StateRetrying {
		t.Fatalf("status %+v", CurrentStatus())
	}
}
