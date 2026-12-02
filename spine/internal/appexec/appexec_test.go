package appexec

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// ─── A fake Incus ────────────────────────────────────────────

type fakeRuntime struct {
	mu        sync.Mutex
	instances map[string]Instance
	networks  map[string]Network
	files     map[string][]byte
	specs     []ExecSpec
}

func (f *fakeRuntime) Instance(_ context.Context, name string) (Instance, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	instance, ok := f.instances[name]
	if !ok {
		return Instance{}, ErrNotFound
	}
	return instance, nil
}

func (f *fakeRuntime) Network(_ context.Context, name string) (Network, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	network, ok := f.networks[name]
	if !ok {
		return Network{}, ErrNotFound
	}
	return network, nil
}

func (f *fakeRuntime) ReadFile(_ context.Context, instance, path string, _ int64) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	data, ok := f.files[instance+path]
	if !ok {
		return nil, os.ErrNotExist
	}
	return data, nil
}

// Command runs the argv on this machine, so the tests see real streams and exit codes.
func (f *fakeRuntime) Command(ctx context.Context, spec ExecSpec) *exec.Cmd {
	f.mu.Lock()
	f.specs = append(f.specs, spec)
	f.mu.Unlock()
	return exec.CommandContext(ctx, spec.Argv[0], spec.Argv[1:]...)
}

func (f *fakeRuntime) set(name string, change func(*Instance)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	instance := f.instances[name]
	change(&instance)
	f.instances[name] = instance
}

func (f *fakeRuntime) lastSpec(t *testing.T) ExecSpec {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.specs) == 0 {
		t.Fatal("no command was run")
	}
	return f.specs[len(f.specs)-1]
}

func tags(app, installation string) map[string]string {
	return map[string]string{AppTag: app, InstallationTag: installation}
}

const passwd = "root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1000::/home/node:/bin/sh\n"
const group = "root:x:0:\nnode:x:1000:\nstaff:x:50:node\n"

// world is one Nod-like app (main + two sidecars) and another app (other) on the same box.
func world() *fakeRuntime {
	running := func(app string, ips ...string) Instance {
		network := map[string]string{"nod": "yeapp1", "other": "yeapp2"}[app]
		return Instance{Config: tags(app, "inst-"+app), Running: true, NICs: []NIC{{Device: "eth0", Network: network, IPv4: ips}}}
	}
	f := &fakeRuntime{
		instances: map[string]Instance{
			"app-nod-main":          running("nod", "127.0.0.1"),
			"app-nod-nod-workspace": running("nod", "10.76.0.3"),
			"app-nod-nod-browser":   running("nod", "10.76.0.4"),
			"app-nod-db":            running("nod", "10.76.0.5"),
			"app-other-main":        running("other", "10.76.0.34"),
		},
		networks: map[string]Network{
			"yeapp1": {Name: "yeapp1", Config: map[string]string{"ipv4.address": "10.76.0.1/27", AppTag: "nod", InstallationTag: "inst-nod"}},
			"yeapp2": {Name: "yeapp2", Config: map[string]string{"ipv4.address": "10.76.0.33/27", AppTag: "other", InstallationTag: "inst-other"}},
		},
		files: map[string][]byte{
			"app-nod-nod-workspace/etc/passwd": []byte(passwd),
			"app-nod-nod-workspace/etc/group":  []byte(group),
		},
	}
	for name, instance := range f.instances {
		instance.Name = name
		f.instances[name] = instance
	}
	return f
}

func nodRegistration() Registration {
	return Registration{
		AppID: "nod", InstallationID: "inst-nod", Network: "yeapp1", Main: "app-nod-main",
		Sidecars: map[string]string{"nod-workspace": "app-nod-nod-workspace", "nod-browser": "app-nod-nod-browser"},
	}
}

// testManager listens on 127.0.0.1 (the fake main's address) instead of the gateway.
func testManager(t *testing.T, runtime Runtime, statePath string) (*Manager, func() string) {
	t.Helper()
	manager := NewManager(runtime, statePath)
	var mu sync.Mutex
	var address string
	manager.listen = func(gateway string) (net.Listener, error) {
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err == nil {
			mu.Lock()
			address = listener.Addr().String()
			mu.Unlock()
		}
		return listener, err
	}
	t.Cleanup(manager.Close)
	return manager, func() string { mu.Lock(); defer mu.Unlock(); return address }
}

func register(t *testing.T, f *fakeRuntime) (*Manager, string) {
	t.Helper()
	manager, address := testManager(t, f, "")
	status, err := manager.Put(context.Background(), nodRegistration())
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if !status.Listening || status.Gateway != "10.76.0.1" || status.Address != "10.76.0.1:2375" {
		t.Fatalf("status = %+v", status)
	}
	return manager, address()
}

// ─── A minimal Docker client ─────────────────────────────────

type reply struct {
	status int
	header http.Header
	body   []byte
}

func call(t *testing.T, address, method, path string, body any) reply {
	t.Helper()
	var data []byte
	if body != nil {
		var err error
		if data, err = json.Marshal(body); err != nil {
			t.Fatal(err)
		}
	}
	request, err := http.NewRequest(method, "http://"+address+path, bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer response.Body.Close()
	out, _ := io.ReadAll(response.Body)
	return reply{status: response.StatusCode, header: response.Header, body: out}
}

func execCreateBody(cmd []string, user, dir string) map[string]any {
	return map[string]any{
		"User": user, "Privileged": false, "Tty": false, "AttachStdin": true, "AttachStderr": true,
		"AttachStdout": true, "DetachKeys": "", "Env": nil, "WorkingDir": dir, "Cmd": cmd,
	}
}

func createExec(t *testing.T, address, container string, body map[string]any) string {
	t.Helper()
	created := call(t, address, http.MethodPost, "/v1.44/containers/"+container+"/exec", body)
	if created.status != http.StatusCreated {
		t.Fatalf("exec create = %d %s", created.status, created.body)
	}
	var id struct{ Id string }
	if err := json.Unmarshal(created.body, &id); err != nil || len(id.Id) != 64 {
		t.Fatalf("exec create body %s", created.body)
	}
	return id.Id
}

type streams struct {
	head           *http.Response
	stdout, stderr bytes.Buffer
}

// startExec does what the Docker CLI does: an upgrade request, stdin, a half-close, then frames until the end.
func startExec(t *testing.T, address, id, stdin string) streams {
	t.Helper()
	conn, err := net.DialTimeout("tcp4", address, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	body := `{"Detach":false,"Tty":false}`
	fmt.Fprintf(conn, "POST /v1.44/exec/%s/start HTTP/1.1\r\nHost: api\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: %d\r\n\r\n%s", id, len(body), body)
	reader := bufio.NewReader(conn)
	head, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	var out streams
	out.head = head
	if head.StatusCode != http.StatusSwitchingProtocols {
		data, _ := io.ReadAll(head.Body)
		t.Fatalf("exec start = %d %s", head.StatusCode, data)
	}
	if stdin != "" {
		if _, err := io.WriteString(conn, stdin); err != nil {
			t.Fatal(err)
		}
	}
	if err := conn.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	for {
		var header [8]byte
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			if errors.Is(err, io.EOF) {
				return out
			}
			t.Fatalf("reading frames: %v", err)
		}
		chunk := make([]byte, binary.BigEndian.Uint32(header[4:]))
		if _, err := io.ReadFull(reader, chunk); err != nil {
			t.Fatal(err)
		}
		switch header[0] {
		case 1:
			out.stdout.Write(chunk)
		case 2:
			out.stderr.Write(chunk)
		default:
			t.Fatalf("frame of stream %d", header[0])
		}
	}
}

type execState struct {
	Running  bool
	ExitCode *int
}

func inspectExec(t *testing.T, address, id string) execState {
	t.Helper()
	got := call(t, address, http.MethodGet, "/v1.44/exec/"+id+"/json", nil)
	if got.status != http.StatusOK {
		t.Fatalf("exec inspect = %d %s", got.status, got.body)
	}
	var state execState
	if err := json.Unmarshal(got.body, &state); err != nil {
		t.Fatal(err)
	}
	return state
}

// ─── The docker exec sequence ────────────────────────────────

func TestDockerExecSequence(t *testing.T) {
	f := world()
	_, address := register(t, f)

	ping := call(t, address, http.MethodHead, "/_ping", nil)
	if ping.status != http.StatusOK || ping.header.Get("Api-Version") != "1.44" {
		t.Fatalf("ping = %d %v", ping.status, ping.header)
	}
	if got := call(t, address, http.MethodGet, "/_ping", nil); string(got.body) != "OK" {
		t.Fatalf("GET _ping body %q", got.body)
	}
	if got := call(t, address, http.MethodGet, "/version", nil); got.status != http.StatusOK || !strings.Contains(string(got.body), `"ApiVersion":"1.44"`) {
		t.Fatalf("version = %d %s", got.status, got.body)
	}

	inspect := call(t, address, http.MethodGet, "/v1.44/containers/nod-workspace/json", nil)
	var container struct {
		Name  string
		State struct{ Running bool }
	}
	if err := json.Unmarshal(inspect.body, &container); err != nil || inspect.status != http.StatusOK || container.Name != "/nod-workspace" || !container.State.Running {
		t.Fatalf("inspect = %d %s", inspect.status, inspect.body)
	}

	id := createExec(t, address, "nod-workspace", execCreateBody([]string{"sh", "-c", "cat; echo to-stderr >&2; exit 3"}, "node", "/var/tmp"))
	if state := inspectExec(t, address, id); state.Running || state.ExitCode != nil {
		t.Fatalf("before start: %+v", state)
	}
	out := startExec(t, address, id, "hello from stdin\n")
	if out.head.Header.Get("Content-Type") != "application/vnd.docker.multiplexed-stream" {
		t.Fatalf("start content type %q", out.head.Header.Get("Content-Type"))
	}
	if out.stdout.String() != "hello from stdin\n" || out.stderr.String() != "to-stderr\n" {
		t.Fatalf("stdout %q stderr %q", out.stdout.String(), out.stderr.String())
	}
	state := inspectExec(t, address, id)
	if state.Running || state.ExitCode == nil || *state.ExitCode != 3 {
		t.Fatalf("after: %+v", state)
	}

	spec := f.lastSpec(t)
	want := ExecSpec{
		Instance: "app-nod-nod-workspace", UID: 1000, GID: 1000, Cwd: "/var/tmp", Env: []string{"HOME=/home/node"},
		Argv: []string{"sh", "-c", "cat; echo to-stderr >&2; exit 3"},
	}
	if !reflect.DeepEqual(spec, want) {
		t.Fatalf("spec = %+v, want %+v", spec, want)
	}

	// An exec starts once.
	again := call(t, address, http.MethodPost, "/v1.44/exec/"+id+"/start", map[string]any{"Detach": false, "Tty": false})
	if again.status != http.StatusConflict {
		t.Fatalf("second start = %d", again.status)
	}
}

func TestNodUserAndDefaults(t *testing.T) {
	f := world()
	f.set("app-nod-nod-workspace", func(instance *Instance) {
		instance.Config["oci.uid"] = "1000"
		instance.Config["oci.gid"] = "1000"
		instance.Config["oci.cwd"] = "/app"
	})
	_, address := register(t, f)

	// Nod's per-thread user: a uid with no passwd entry and a numeric group.
	id := createExec(t, address, "nod-workspace", execCreateBody([]string{"true"}, "25000:1002", "/var/tmp"))
	startExec(t, address, id, "")
	if spec := f.lastSpec(t); spec.UID != 25000 || spec.GID != 1002 || spec.Env[0] != "HOME=/" || spec.Cwd != "/var/tmp" {
		t.Fatalf("spec = %+v", spec)
	}
	// No User or WorkingDir: the image's.
	id = createExec(t, address, "nod-workspace", execCreateBody([]string{"true"}, "", ""))
	startExec(t, address, id, "")
	if spec := f.lastSpec(t); spec.UID != 1000 || spec.GID != 1000 || spec.Cwd != "/app" || spec.Env[0] != "HOME=/home/node" {
		t.Fatalf("spec = %+v", spec)
	}
	// An unknown user fails the start, as in Docker.
	id = createExec(t, address, "nod-workspace", execCreateBody([]string{"true"}, "nobody-here", ""))
	got := call(t, address, http.MethodPost, "/exec/"+id+"/start", map[string]any{"Detach": false, "Tty": false})
	if got.status != http.StatusInternalServerError || !strings.Contains(string(got.body), "unable to find user nobody-here") {
		t.Fatalf("unknown user start = %d %s", got.status, got.body)
	}
}

func TestExitCodeOfAKilledCommand(t *testing.T) {
	f := world()
	_, address := register(t, f)
	id := createExec(t, address, "nod-workspace", execCreateBody([]string{"sh", "-c", "kill -9 $$"}, "", ""))
	startExec(t, address, id, "")
	if state := inspectExec(t, address, id); state.ExitCode == nil || *state.ExitCode != 137 {
		t.Fatalf("state = %+v", state)
	}
}

// ─── Refused calls ───────────────────────────────────────────

func TestRefusedCalls(t *testing.T) {
	f := world()
	_, address := register(t, f)
	start := map[string]any{"Detach": false, "Tty": false}
	cases := []struct {
		name, method, path string
		body               any
	}{
		{"list containers", http.MethodGet, "/v1.44/containers/json", nil},
		{"create a container", http.MethodPost, "/v1.44/containers/create", map[string]any{"Image": "alpine"}},
		{"start a container", http.MethodPost, "/v1.44/containers/nod-workspace/start", nil},
		{"stop a container", http.MethodPost, "/v1.44/containers/nod-workspace/stop", nil},
		{"remove a container", http.MethodDelete, "/v1.44/containers/nod-workspace", nil},
		{"attach", http.MethodPost, "/v1.44/containers/nod-workspace/attach", nil},
		{"archive", http.MethodGet, "/v1.44/containers/nod-workspace/archive?path=/", nil},
		{"images", http.MethodGet, "/v1.44/images/json", nil},
		{"pull", http.MethodPost, "/v1.44/images/create?fromImage=alpine", nil},
		{"build", http.MethodPost, "/v1.44/build", nil},
		{"networks", http.MethodGet, "/v1.44/networks", nil},
		{"volumes", http.MethodGet, "/v1.44/volumes", nil},
		{"info", http.MethodGet, "/v1.44/info", nil},
		{"events", http.MethodGet, "/v1.44/events", nil},
		{"Incus API", http.MethodGet, "/1.0/instances", nil},
		{"inspect main", http.MethodGet, "/v1.44/containers/main/json", nil},
		{"inspect main by instance", http.MethodGet, "/v1.44/containers/app-nod-main/json", nil},
		{"inspect a sidecar not in exec", http.MethodGet, "/v1.44/containers/db/json", nil},
		{"inspect a sidecar by instance", http.MethodGet, "/v1.44/containers/app-nod-nod-workspace/json", nil},
		{"inspect another app's container", http.MethodGet, "/v1.44/containers/app-other-main/json", nil},
		{"exec in main", http.MethodPost, "/v1.44/containers/main/exec", execCreateBody([]string{"id"}, "", "")},
		{"exec in another app's container", http.MethodPost, "/v1.44/containers/app-other-main/exec", execCreateBody([]string{"id"}, "", "")},
		{"exec privileged", http.MethodPost, "/v1.44/containers/nod-workspace/exec", func() map[string]any {
			body := execCreateBody([]string{"id"}, "", "")
			body["Privileged"] = true
			return body
		}()},
		{"exec with a TTY", http.MethodPost, "/v1.44/containers/nod-workspace/exec", func() map[string]any {
			body := execCreateBody([]string{"id"}, "", "")
			body["Tty"] = true
			return body
		}()},
		{"exec with an unknown field", http.MethodPost, "/v1.44/containers/nod-workspace/exec", func() map[string]any {
			body := execCreateBody([]string{"id"}, "", "")
			body["HostConfig"] = map[string]any{"Privileged": true}
			return body
		}()},
		{"exec without Cmd", http.MethodPost, "/v1.44/containers/nod-workspace/exec", execCreateBody([]string{}, "", "")},
		{"exec with a relative WorkingDir", http.MethodPost, "/v1.44/containers/nod-workspace/exec", execCreateBody([]string{"id"}, "", "tmp")},
		{"exec with a bad user", http.MethodPost, "/v1.44/containers/nod-workspace/exec", execCreateBody([]string{"id"}, "root;id", "")},
		{"exec resize", http.MethodPost, "/v1.44/exec/" + strings.Repeat("a", 64) + "/resize", nil},
		{"exec inspect by POST", http.MethodPost, "/v1.44/exec/" + strings.Repeat("a", 64) + "/json", start},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := call(t, address, c.method, c.path, c.body); got.status != http.StatusForbidden {
				t.Fatalf("%s %s = %d %s, want 403", c.method, c.path, got.status, got.body)
			}
		})
	}

	id := createExec(t, address, "nod-workspace", execCreateBody([]string{"id"}, "", ""))
	for name, body := range map[string]any{
		"detached start": map[string]any{"Detach": true, "Tty": false},
		"tty start":      map[string]any{"Detach": false, "Tty": true},
		"unknown field":  map[string]any{"Detach": false, "Tty": false, "Stream": true},
	} {
		if got := call(t, address, http.MethodPost, "/exec/"+id+"/start", body); got.status != http.StatusForbidden {
			t.Fatalf("%s = %d %s, want 403", name, got.status, got.body)
		}
	}
	if got := call(t, address, http.MethodGet, "/exec/"+strings.Repeat("b", 64)+"/json", nil); got.status != http.StatusNotFound {
		t.Fatalf("unknown exec = %d", got.status)
	}
	if len(f.specs) != 0 {
		t.Fatalf("a refused call ran a command: %+v", f.specs)
	}
}

func TestOnlyMainMayCall(t *testing.T) {
	f := world()
	// The test client connects from 127.0.0.1; main is somewhere else, so the client is a sidecar (or anyone).
	f.set("app-nod-main", func(instance *Instance) { instance.NICs[0].IPv4 = []string{"10.76.0.2"} })
	_, address := register(t, f)
	for _, path := range []string{"/_ping", "/version", "/v1.44/containers/nod-workspace/json"} {
		if got := call(t, address, http.MethodGet, path, nil); got.status != http.StatusForbidden {
			t.Fatalf("%s from a sidecar = %d, want 403", path, got.status)
		}
	}
	if got := call(t, address, http.MethodPost, "/v1.44/containers/nod-workspace/exec", execCreateBody([]string{"id"}, "", "")); got.status != http.StatusForbidden {
		t.Fatalf("exec from a sidecar = %d, want 403", got.status)
	}
}

// An app on the home network has lan0 on yelan too. Anyone on the LAN can take that address and route to the
// gateway through the box, so only main's address on the app's own network is trusted.
func TestMainsOtherNICsAreNotTrusted(t *testing.T) {
	f := world()
	f.set("app-nod-main", func(instance *Instance) {
		instance.NICs = []NIC{
			{Device: "eth0", Network: "yeapp1", IPv4: []string{"10.76.0.2"}},
			{Device: "lan0", Network: "yelan", IPv4: []string{"127.0.0.1"}},
		}
	})
	_, address := register(t, f)
	for _, path := range []string{"/_ping", "/version", "/v1.44/containers/nod-workspace/json"} {
		if got := call(t, address, http.MethodGet, path, nil); got.status != http.StatusForbidden {
			t.Fatalf("%s from main's lan0 address = %d, want 403", path, got.status)
		}
	}
	if got := call(t, address, http.MethodPost, "/v1.44/containers/nod-workspace/exec", execCreateBody([]string{"id"}, "", "")); got.status != http.StatusForbidden {
		t.Fatalf("exec from main's lan0 address = %d, want 403", got.status)
	}
	if len(f.specs) != 0 {
		t.Fatalf("a refused call ran a command: %+v", f.specs)
	}

	// A NIC on another app's network or with no network (a bridged parent) is not trusted either.
	for _, nic := range []NIC{{Device: "eth1", Network: "yeapp2"}, {Device: "eth1"}} {
		f := world()
		nic.IPv4 = []string{"127.0.0.1"}
		f.set("app-nod-main", func(instance *Instance) {
			instance.NICs = []NIC{{Device: "eth0", Network: "yeapp1", IPv4: []string{"10.76.0.2"}}, nic}
		})
		_, address := register(t, f)
		if got := call(t, address, http.MethodGet, "/_ping", nil); got.status != http.StatusForbidden {
			t.Fatalf("ping from main's %+v = %d, want 403", nic, got.status)
		}
	}

	// The same address on main's NIC on the app network is main.
	f = world()
	f.set("app-nod-main", func(instance *Instance) {
		instance.NICs = []NIC{
			{Device: "lan0", Network: "yelan", IPv4: []string{"192.168.1.57"}},
			{Device: "eth0", Network: "yeapp1", IPv4: []string{"127.0.0.1"}},
		}
	})
	_, address = register(t, f)
	if got := call(t, address, http.MethodGet, "/_ping", nil); got.status != http.StatusOK {
		t.Fatalf("ping from main's eth0 = %d, want 200", got.status)
	}
}

// instanceFrom credits each address to the NIC device whose interface (and MAC address) it is on.
func TestInstanceFromPairsAddressesWithDevices(t *testing.T) {
	var info instanceInfo
	var state instanceState
	if err := json.Unmarshal([]byte(`{
		"config": {"user.youeye.app_id": "nod"},
		"expanded_config": {"volatile.eth0.hwaddr": "10:66:6a:00:00:02", "volatile.lan0.hwaddr": "10:66:6a:00:00:57",
			"volatile.spoof.hwaddr": "10:66:6a:00:00:99"},
		"expanded_devices": {
			"eth0": {"type": "nic", "network": "yeapp1"},
			"lan0": {"type": "nic", "network": "yelan", "name": "lan0"},
			"spoof": {"type": "nic", "network": "yeapp1", "name": "eth9"},
			"root": {"type": "disk", "path": "/", "pool": "default"},
			"usb": {"type": "unix-char", "path": "/dev/ttyUSB0"}
		}}`), &info); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"status": "Running", "network": {
		"lo": {"hwaddr": "", "addresses": [{"family": "inet", "address": "127.0.0.1"}]},
		"eth0": {"hwaddr": "10:66:6A:00:00:02", "addresses": [{"family": "inet", "address": "10.76.0.2"}, {"family": "inet6", "address": "fe80::1"}]},
		"lan0": {"hwaddr": "10:66:6a:00:00:57", "addresses": [{"family": "inet", "address": "192.168.1.57"}]},
		"eth9": {"hwaddr": "10:66:6a:00:00:01", "addresses": [{"family": "inet", "address": "10.76.0.9"}]}
	}}`), &state); err != nil {
		t.Fatal(err)
	}
	instance := instanceFrom("app-nod-main", info, state)
	if !instance.Running || instance.Config[AppTag] != "nod" {
		t.Fatalf("instance = %+v", instance)
	}
	if got := instance.IPv4On("yeapp1"); len(got) != 1 || got[0] != "10.76.0.2" {
		t.Fatalf("IPv4On(yeapp1) = %v, want [10.76.0.2] (eth9's MAC is not its device's)", got)
	}
	if got := instance.IPv4On("yelan"); len(got) != 1 || got[0] != "192.168.1.57" {
		t.Fatalf("IPv4On(yelan) = %v", got)
	}
	if got := instance.IPv4On(""); len(got) != 0 {
		t.Fatalf("IPv4On(\"\") = %v, want none", got)
	}
}

func TestPutRefusesAnotherAppsContainers(t *testing.T) {
	f := world()
	manager, _ := testManager(t, f, "")
	cases := map[string]func(*Registration){
		"another app's sidecar":    func(r *Registration) { r.Sidecars["nod-workspace"] = "app-other-main" },
		"another app's main":       func(r *Registration) { r.Main = "app-other-main" },
		"another app's network":    func(r *Registration) { r.Network = "yeapp2" },
		"another installation":     func(r *Registration) { r.InstallationID = "inst-old" },
		"a missing instance":       func(r *Registration) { r.Sidecars["nod-workspace"] = "app-nod-gone" },
		"main as a sidecar":        func(r *Registration) { r.Sidecars["nod-workspace"] = "app-nod-main" },
		"a sidecar called main":    func(r *Registration) { r.Sidecars["main"] = "app-nod-db" },
		"no sidecars":              func(r *Registration) { r.Sidecars = map[string]string{} },
		"an invalid instance name": func(r *Registration) { r.Sidecars["nod-workspace"] = "../x" },
		"an invalid app id":        func(r *Registration) { r.AppID = "Nod!" },
		"an instance listed twice": func(r *Registration) { r.Sidecars["again"] = "app-nod-nod-browser" },
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			reg := nodRegistration()
			change(&reg)
			_, err := manager.Put(context.Background(), reg)
			var refused *ValidationError
			if !errors.As(err, &refused) {
				t.Fatalf("Put = %v, want a ValidationError", err)
			}
		})
	}
	if len(manager.List()) != 0 {
		t.Fatalf("a refused registration was kept: %+v", manager.List())
	}
}

func TestASidecarThatStopsBeingTheAppsIsRefused(t *testing.T) {
	f := world()
	_, address := register(t, f)
	f.set("app-nod-nod-workspace", func(instance *Instance) {
		instance.Config = tags("other", "inst-other")
	})
	if got := call(t, address, http.MethodPost, "/v1.44/containers/nod-workspace/exec", execCreateBody([]string{"id"}, "", "")); got.status != http.StatusForbidden {
		t.Fatalf("exec in a re-tagged instance = %d, want 403", got.status)
	}
}

func TestStoppedSidecar(t *testing.T) {
	f := world()
	_, address := register(t, f)
	f.set("app-nod-nod-browser", func(instance *Instance) { instance.Running = false })
	if got := call(t, address, http.MethodPost, "/v1.44/containers/nod-browser/exec", execCreateBody([]string{"id"}, "", "")); got.status != http.StatusConflict {
		t.Fatalf("exec in a stopped sidecar = %d, want 409", got.status)
	}
}

// ─── Lifecycle ───────────────────────────────────────────────

func TestDeleteStopsTheListenerAndRunningCommands(t *testing.T) {
	f := world()
	manager, address := register(t, f)
	id := createExec(t, address, "nod-workspace", execCreateBody([]string{"sleep", "30"}, "", ""))
	done := make(chan time.Duration, 1)
	go func() {
		started := time.Now()
		startExec(t, address, id, "")
		done <- time.Since(started)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		app := manager.apps["nod"]
		app.mu.Lock()
		running := app.running
		app.mu.Unlock()
		if running == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the command never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !manager.Delete("nod") {
		t.Fatal("Delete found nothing")
	}
	select {
	case took := <-done:
		if took > 10*time.Second {
			t.Fatalf("the stream ended after %v", took)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the running command outlived its registration")
	}
	if _, err := net.DialTimeout("tcp4", address, time.Second); err == nil {
		t.Fatal("the listener still accepts connections")
	}
	if _, ok := manager.Get("nod"); ok {
		t.Fatal("the registration is still there")
	}
}

func TestPutAgainKeepsTheListener(t *testing.T) {
	f := world()
	manager, address := register(t, f)
	reg := nodRegistration()
	delete(reg.Sidecars, "nod-browser")
	if _, err := manager.Put(context.Background(), reg); err != nil {
		t.Fatal(err)
	}
	if got := call(t, address, http.MethodGet, "/v1.44/containers/nod-browser/json", nil); got.status != http.StatusForbidden {
		t.Fatalf("a sidecar no longer in exec = %d, want 403", got.status)
	}
	if got := call(t, address, http.MethodGet, "/v1.44/containers/nod-workspace/json", nil); got.status != http.StatusOK {
		t.Fatalf("workspace = %d", got.status)
	}
}

func TestRegistrationsSurviveARestart(t *testing.T) {
	f := world()
	state := filepath.Join(t.TempDir(), "state", "app-exec.json")
	manager, _ := testManager(t, f, state)
	if _, err := manager.Put(context.Background(), nodRegistration()); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(state)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("state file: %v %v", info, err)
	}
	manager.Close()

	restarted, address := testManager(t, f, state)
	if err := restarted.Restore(context.Background()); err != nil {
		t.Fatal(err)
	}
	status, ok := restarted.Get("nod")
	if !ok || !status.Listening || !reflect.DeepEqual(status.Registration, nodRegistration()) {
		t.Fatalf("restored = %+v %v", status, ok)
	}
	if got := call(t, address(), http.MethodGet, "/_ping", nil); got.status != http.StatusOK {
		t.Fatalf("restored ping = %d", got.status)
	}
	restarted.Close()

	// The app was uninstalled while Spine was down: its network is gone, and so is the registration.
	delete(f.networks, "yeapp1")
	again, _ := testManager(t, f, state)
	if err := again.Restore(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(again.List()) != 0 {
		t.Fatalf("a registration of a removed app was restored: %+v", again.List())
	}
	data, _ := os.ReadFile(state)
	if strings.Contains(string(data), "nod") {
		t.Fatalf("the state file still has the removed app: %s", data)
	}
}

// slowNetworks is Incus at box start: Network answers only when released.
type slowNetworks struct {
	*fakeRuntime
	asked   chan struct{}
	release chan struct{}
}

func (s slowNetworks) Network(ctx context.Context, name string) (Network, error) {
	s.asked <- struct{}{}
	<-s.release
	return s.fakeRuntime.Network(ctx, name)
}

func TestRestoreDoesNotHoldTheManagerWhileIncusIsSlow(t *testing.T) {
	f := world()
	state := filepath.Join(t.TempDir(), "app-exec.json")
	first, _ := testManager(t, f, state)
	if _, err := first.Put(context.Background(), nodRegistration()); err != nil {
		t.Fatal(err)
	}
	first.Close()

	slow := slowNetworks{fakeRuntime: f, asked: make(chan struct{}, 1), release: make(chan struct{})}
	restarted, _ := testManager(t, slow, state)
	done := make(chan error, 1)
	go func() { done <- restarted.Restore(context.Background()) }()
	<-slow.asked

	// While Restore waits for Incus, the Control Panel's calls are answered, and its Delete is not undone.
	listed := make(chan int, 1)
	go func() { listed <- len(restarted.List()) }()
	select {
	case n := <-listed:
		if n != 0 {
			t.Fatalf("List during Restore = %d apps", n)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("List blocked behind Restore")
	}
	restarted.Delete("nod")
	close(slow.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if apps := restarted.List(); len(apps) != 0 {
		t.Fatalf("Restore brought back an app deleted while it ran: %+v", apps)
	}
	data, _ := os.ReadFile(state)
	if strings.Contains(string(data), `"nod"`) {
		t.Fatalf("the state file still has the deleted app: %s", data)
	}
}

// ─── Units ───────────────────────────────────────────────────

func TestResolveUser(t *testing.T) {
	f := world()
	workspace := f.instances["app-nod-nod-workspace"]
	cases := []struct {
		user string
		want Identity
	}{
		{"", Identity{UID: 0, GID: 0, Home: "/root"}},
		{"root", Identity{UID: 0, GID: 0, Home: "/root"}},
		{"node", Identity{UID: 1000, GID: 1000, Home: "/home/node"}},
		{"1000", Identity{UID: 1000, GID: 1000, Home: "/home/node"}},
		{"node:staff", Identity{UID: 1000, GID: 50, Home: "/home/node"}},
		{"25000:1002", Identity{UID: 25000, GID: 1002, Home: "/"}},
		{"25000", Identity{UID: 25000, GID: 0, Home: "/"}},
	}
	for _, c := range cases {
		got, err := ResolveUser(context.Background(), f, workspace, c.user)
		if err != nil || got != c.want {
			t.Errorf("ResolveUser(%q) = %+v, %v; want %+v", c.user, got, err, c.want)
		}
	}
	for _, user := range []string{"ghost", "node:ghosts", "a b", "x:y:z", "../root"} {
		if _, err := ResolveUser(context.Background(), f, workspace, user); err == nil {
			t.Errorf("ResolveUser(%q) succeeded", user)
		}
	}
}

func TestCommandArgs(t *testing.T) {
	got := CommandArgs(ExecSpec{
		Instance: "app-nod-nod-workspace", UID: 25000, GID: 1002, Cwd: "/var/tmp", Env: []string{"HOME=/"},
		Argv: []string{"--version", "-c", "x"},
	})
	want := []string{
		"exec", "app-nod-nod-workspace", "--force-noninteractive", "--user", "25000", "--group", "1002",
		"--cwd", "/var/tmp", "--env", "HOME=/", "--", "--version", "-c", "x",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("CommandArgs = %q", got)
	}
}
