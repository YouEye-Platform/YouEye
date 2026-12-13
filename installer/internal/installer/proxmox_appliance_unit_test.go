package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

// Every test starts away from the host's real Proxmox folders: a test that needs them points the seams at its own
// (useProxmoxUnitSeams).
func init() {
	away := filepath.Join(os.TempDir(), fmt.Sprintf("youeye-installer-test-%d", os.Getpid()))
	proxmoxClusterNodesDir = filepath.Join(away, "nodes")
	proxmoxVMConfigDir = filepath.Join(away, "qemu-server")
	proxmoxInstallRunDir = filepath.Join(away, "run")
}

// fakeProxmoxHost answers like a Proxmox host with one VM: qm keeps the VM's configuration and power state,
// systemctl the install unit's state, and any other command is answered from outputs. It is safe for the
// follower's goroutine.
type fakeProxmoxHost struct {
	mu        sync.Mutex
	calls     []string
	outputs   map[string]string
	vmid      string
	exists    bool
	running   bool
	config    map[string]string
	unitState string
	// systemdRunFails makes systemd-run refuse, as it does for a unit of that name that another start just made.
	systemdRunFails bool
	// stopAfterStatus powers the VM off after that many "qm status" reads while it runs (0: never).
	stopAfterStatus int
	statusReads     int
}

func newFakeProxmoxHost(vmid int) *fakeProxmoxHost {
	return &fakeProxmoxHost{outputs: map[string]string{}, vmid: fmt.Sprint(vmid), config: map[string]string{}, unitState: "inactive"}
}

func (host *fakeProxmoxHost) Run(name string, args ...string) (string, error) {
	host.mu.Lock()
	defer host.mu.Unlock()
	key := strings.Join(append([]string{name}, args...), " ")
	host.calls = append(host.calls, key)
	failed := fmt.Errorf("exit status 2")
	switch {
	case name == "systemctl" && len(args) == 2 && args[0] == "is-active":
		if proxmoxUnitStateActive(host.unitState) {
			return host.unitState, nil
		}
		return host.unitState, fmt.Errorf("exit status 3")
	case name == "systemd-run":
		if host.systemdRunFails {
			return "Failed to start transient service unit: Unit youeye-install-" + host.vmid + ".service already exists.", fmt.Errorf("exit status 1")
		}
		host.unitState = "active"
		return "", nil
	case name == "qm" && len(args) >= 2 && args[1] == host.vmid:
		switch args[0] {
		case "config":
			if !host.exists {
				return "Configuration file 'nodes/pve/qemu-server/" + host.vmid + ".conf' does not exist", failed
			}
			keys := make([]string, 0, len(host.config))
			for key := range host.config {
				keys = append(keys, key)
			}
			sort.Strings(keys)
			lines := make([]string, 0, len(keys))
			for _, key := range keys {
				lines = append(lines, key+": "+host.config[key])
			}
			return strings.Join(lines, "\n"), nil
		case "create":
			host.exists = true
			for index := 2; index+1 < len(args); index += 2 {
				host.config[strings.TrimPrefix(args[index], "--")] = args[index+1]
			}
			return "", nil
		case "set":
			if !host.exists {
				return "", failed
			}
			if args[2] == "--delete" {
				if _, ok := host.config[args[3]]; !ok {
					return "", failed
				}
				delete(host.config, args[3])
				return "", nil
			}
			host.config[strings.TrimPrefix(args[2], "--")] = args[3]
			return "", nil
		case "start":
			host.running = true
			host.statusReads = 0
			return "", nil
		case "stop":
			host.running = false
			return "", nil
		case "status":
			if !host.exists {
				return "", failed
			}
			if host.running {
				host.statusReads++
				if host.stopAfterStatus > 0 && host.statusReads >= host.stopAfterStatus {
					host.running = false
				}
			}
			if host.running {
				return "status: running", nil
			}
			return "status: stopped", nil
		}
	}
	if output, ok := host.outputs[key]; ok {
		return output, nil
	}
	return "", failed
}

func (host *fakeProxmoxHost) callList() []string {
	host.mu.Lock()
	defer host.mu.Unlock()
	return append([]string(nil), host.calls...)
}

func (host *fakeProxmoxHost) setUnitState(state string) {
	host.mu.Lock()
	defer host.mu.Unlock()
	host.unitState = state
}

// useProxmoxUnitSeams points the unit's folder, the VM configurations and the installer at a test's own folders,
// and makes the waits short.
func useProxmoxUnitSeams(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	previousRun, previousConfigs, previousExe := proxmoxInstallRunDir, proxmoxVMConfigDir, proxmoxInstallerExecutable
	previousNodes := proxmoxClusterNodesDir
	previousFollow, previousStatus := proxmoxFollowInterval, proxmoxInstallerStatusInterval
	previousIP, previousReady, previousSetup := proxmoxGuestIPPollInterval, proxmoxReadyPollInterval, proxmoxSetupPollInterval
	previousTimeout, previousSocket, previousSetupPage := proxmoxInstallTimeout, proxmoxSerialSocketPath, proxmoxWaitForSetupPage
	previousStartup := proxmoxGuestStartupTimeout
	t.Cleanup(func() {
		proxmoxInstallRunDir, proxmoxVMConfigDir, proxmoxInstallerExecutable = previousRun, previousConfigs, previousExe
		proxmoxFollowInterval, proxmoxInstallerStatusInterval = previousFollow, previousStatus
		proxmoxGuestIPPollInterval, proxmoxReadyPollInterval, proxmoxSetupPollInterval = previousIP, previousReady, previousSetup
		proxmoxInstallTimeout, proxmoxSerialSocketPath, proxmoxWaitForSetupPage = previousTimeout, previousSocket, previousSetupPage
		proxmoxGuestStartupTimeout = previousStartup
		proxmoxClusterNodesDir = previousNodes
	})
	proxmoxClusterNodesDir = filepath.Join(root, "nodes")
	proxmoxInstallRunDir = filepath.Join(root, "run")
	proxmoxVMConfigDir = filepath.Join(root, "qemu-server")
	if err := os.MkdirAll(proxmoxVMConfigDir, 0o755); err != nil {
		t.Fatal(err)
	}
	proxmoxInstallerExecutable = func() (string, error) { return "/var/cache/youeye-installer/bin/youeye-installer", nil }
	proxmoxFollowInterval = time.Millisecond
	proxmoxInstallerStatusInterval = time.Millisecond
	proxmoxGuestIPPollInterval = time.Millisecond
	proxmoxReadyPollInterval = time.Millisecond
	proxmoxSetupPollInterval = time.Millisecond
	proxmoxSerialSocketPath = func(int) string { return filepath.Join(root, "no-serial") }
	proxmoxWaitForSetupPage = func(context.Context, string, time.Duration) error { return nil }
	return root
}

func reviewedProxmoxModel(t *testing.T, host *fakeProxmoxHost) proxmoxApplianceModel {
	t.Helper()
	opts, err := ParseOptions([]string{"proxmox"}, strings.NewReader(""), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	model := newProxmoxApplianceModel(opts)
	model.runner = host
	updated, _ := model.Update(proxmoxInventoryMsg{Inventory: proxmoxApplianceInventory{
		ImageStorages: []string{"local-lvm"}, ISOStorages: []string{"local"}, Bridges: []string{"vmbr0"}, NextVMID: 9002,
	}})
	model = updated.(proxmoxApplianceModel)
	model.config.ConsoleAccess = consoleAccessPolicy{Schema: consoleAccessSchema, RootPasswordHash: "$y$j9T$salt$hash"}
	model.phase = proxmoxPhaseReview
	model.eraseChoice = 1
	return model
}

// pumpProxmoxProgress feeds the followed updates through Update until the progress page ends.
func pumpProxmoxProgress(t *testing.T, model proxmoxApplianceModel) proxmoxApplianceModel {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for model.phase == proxmoxPhaseProgress {
		messages := make(chan tea.Msg, 1)
		go func() { messages <- listenProxmoxProgress(model.progressCh)() }()
		select {
		case msg := <-messages:
			updated, _ := model.Update(msg)
			model = updated.(proxmoxApplianceModel)
		case <-deadline:
			t.Fatalf("the progress page never ended: stage %q", model.stage)
		}
	}
	return model
}

func TestProxmoxEraseConfirmationStartsTheInstallUnit(t *testing.T) {
	useProxmoxUnitSeams(t)
	for _, name := range proxmoxUnitEnvironment {
		t.Setenv(name, "")
	}
	t.Setenv("YOUEYE_RELEASE_CACHE", "/var/cache/youeye-release-cache")
	t.Setenv("HTTPS_PROXY", "http://proxy.example:3128")
	t.Setenv("SSL_CERT_FILE", "/etc/ssl/certs/home-ca.pem")
	t.Setenv("SSL_CERT_DIR", "certs")
	wantCertDir, _ := filepath.Abs("certs")
	host := newFakeProxmoxHost(9002)
	model := reviewedProxmoxModel(t, host)
	model.config.SSHKeysPath = "keys/admin.pub"
	wantKeys, _ := filepath.Abs("keys/admin.pub")

	updated, cmd := model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	model = updated.(proxmoxApplianceModel)
	if model.phase != proxmoxPhaseProgress || model.followVMID != 9002 || cmd == nil {
		t.Fatalf("confirmation did not follow the unit: phase %v, following %d, err %v", model.phase, model.followVMID, model.err)
	}
	requestPath := startedProxmoxRequestPath(t, host)
	if filepath.Dir(requestPath) != filepath.Join(proxmoxInstallRunDir, "9002") || !strings.HasPrefix(filepath.Base(requestPath), "config-") {
		t.Fatalf("the request is not the run's own file in the VM's folder: %s", requestPath)
	}
	wantArgv := "systemd-run --unit=youeye-install-9002 --collect --quiet --description=YouEye install into VM 9002 " +
		"--property=KillMode=mixed --property=TimeoutStopSec=180 --property=After=pve-cluster.service " +
		"--setenv=YOUEYE_RELEASE_CACHE=/var/cache/youeye-release-cache --setenv=HTTPS_PROXY=http://proxy.example:3128 " +
		"--setenv=SSL_CERT_FILE=/etc/ssl/certs/home-ca.pem --setenv=SSL_CERT_DIR=" + wantCertDir + " " +
		"/var/cache/youeye-installer/bin/youeye-installer proxmox --silent --yes --config " + requestPath
	calls := host.callList()
	if !containsString(calls, wantArgv) {
		t.Fatalf("systemd-run argv:\n%s\nwant:\n%s", strings.Join(calls, "\n"), wantArgv)
	}
	if calls[0] != "systemctl is-active youeye-install-9002.service" {
		t.Fatalf("the unit's state was not checked first: %v", calls)
	}
	request, err := readProxmoxUnitRequest(requestPath)
	if err != nil {
		t.Fatal(err)
	}
	if target, err := os.Readlink(proxmoxInstallProgressPath(9002)); err != nil || filepath.Join(filepath.Dir(requestPath), target) != request.Progress {
		t.Fatalf("progress.ndjson points at %q (%v), the run writes %q", target, err, request.Progress)
	}
	for path, want := range map[string]os.FileMode{filepath.Dir(requestPath): 0o700, request.Progress: 0o600} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != want {
			t.Fatalf("%s mode %#o, want %#o", path, info.Mode().Perm(), want)
		}
	}
	if request.Config.SSHKeysPath != wantKeys {
		t.Fatalf("the unit runs in /, but its keys file is %q", request.Config.SSHKeysPath)
	}
	request.Config.SSHKeysPath = model.config.SSHKeysPath
	if request.Action != proxmoxUnitActionInstall || !request.Config.EraseConfirmed || request.Config.VMID != 9002 ||
		request.Config.ConsoleAccess.RootPasswordHash != "$y$j9T$salt$hash" || !reflect.DeepEqual(request.Config, model.config) {
		t.Fatalf("the unit's request differs from the reviewed install:\n%+v\n%+v", request.Config, model.config)
	}
	if _, err := os.Stat(requestPath); !os.IsNotExist(err) {
		t.Fatalf("the request (it holds the root password hash) was kept after reading: %v", err)
	}
	host.setUnitState("inactive")
	if !strings.Contains(model.progressView(), "You can close this window: the install goes on.") ||
		!strings.Contains(model.progressView(), "journalctl -fu youeye-install-9002") {
		t.Fatalf("the progress page does not say the window may close:\n%s", model.progressView())
	}
}

func TestProxmoxInstallUnitRefusesASecondStart(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	host.unitState = "active"
	_, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: proxmoxApplianceConfig{VMID: 9002}}, host)
	if err == nil || !strings.Contains(err.Error(), "already running") || !strings.Contains(err.Error(), "journalctl -fu youeye-install-9002") {
		t.Fatalf("a second start into VM 9002 was not refused: %v", err)
	}
	for _, call := range host.callList() {
		if strings.HasPrefix(call, "systemd-run") {
			t.Fatalf("a second unit was started: %v", host.callList())
		}
	}
	if requests, _ := filepath.Glob(filepath.Join(proxmoxInstallRunDir, "9002", "config*.json")); len(requests) > 0 {
		t.Fatalf("a refused start wrote a request: %v", requests)
	}

	// In the TUI the refusal is the error page, and nothing follows.
	model := reviewedProxmoxModel(t, host)
	updated, _ := model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	model = updated.(proxmoxApplianceModel)
	if model.phase != proxmoxPhaseError || model.progressCh != nil || !strings.Contains(model.err.Error(), "already running") {
		t.Fatalf("TUI second start: phase %v, err %v", model.phase, model.err)
	}
}

func writeProxmoxProgressFile(t *testing.T, vmid int, updates ...proxmoxApplianceProgress) {
	t.Helper()
	var file bytes.Buffer
	if err := writeProxmoxUnitProgress(&file, io.Discard, func() <-chan proxmoxApplianceProgress {
		channel := make(chan proxmoxApplianceProgress, len(updates))
		for _, update := range updates {
			channel <- update
		}
		close(channel)
		return channel
	}()); err != nil && !strings.Contains(err.Error(), "boom") {
		t.Fatal(err)
	}
	if err := os.MkdirAll(proxmoxInstallDir(vmid), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(proxmoxInstallProgressPath(vmid), file.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}

func followingProxmoxModel(t *testing.T, host *fakeProxmoxHost, vmid int) proxmoxApplianceModel {
	t.Helper()
	opts, err := ParseOptions([]string{"proxmox"}, strings.NewReader(""), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	model := newProxmoxApplianceModel(opts)
	model.runner = host
	updated, _ := model.followInstall(vmid, "", "Following")
	return updated.(proxmoxApplianceModel)
}

func TestProxmoxFollowerTurnsTheProgressFileIntoScreens(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	host.unitState = "active"
	writeProxmoxProgressFile(t, 9002,
		proxmoxApplianceProgress{Stage: "Resolve release", Detail: "Reading the dev channel index", Percent: 0.03},
		proxmoxApplianceProgress{Stage: "Run ISO installer", Detail: "Partitioning", Percent: 0.6},
	)
	model := followingProxmoxModel(t, host, 9002)
	// The unit still runs: the page shows the last stage and waits for more.
	for model.stage != "Run ISO installer" {
		updated, _ := model.Update(listenProxmoxProgress(model.progressCh)())
		model = updated.(proxmoxApplianceModel)
	}
	if model.phase != proxmoxPhaseProgress || model.percent != 0.6 || model.detail != "Partitioning" {
		t.Fatalf("follower screen: phase %v, %.2f, %q", model.phase, model.percent, model.detail)
	}
	// The unit appends its end, with a line it writes in two parts.
	file, err := os.OpenFile(proxmoxInstallProgressPath(9002), os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	done, _ := json.Marshal(proxmoxProgressRecordOf(proxmoxApplianceProgress{Stage: "YouEye is ready", Detail: "https://192.0.2.7:443/login", Percent: 1, Done: true, URL: "https://192.0.2.7:443/login"}))
	file.Write(done[:10])
	time.Sleep(20 * time.Millisecond)
	file.Write(append(done[10:], '\n'))
	file.Close()
	model = pumpProxmoxProgress(t, model)
	if model.phase != proxmoxPhaseDone || model.resultURL != "https://192.0.2.7:443/login" {
		t.Fatalf("follower end: phase %v, url %q, err %v", model.phase, model.resultURL, model.err)
	}
}

func TestProxmoxFollowerReportsAnEndedUnitAndAFailure(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	// Killed half-way: the file has no end and the unit is gone.
	writeProxmoxProgressFile(t, 9002, proxmoxApplianceProgress{Stage: "Run ISO installer", Percent: 0.6})
	model := pumpProxmoxProgress(t, followingProxmoxModel(t, host, 9002))
	if model.phase != proxmoxPhaseError || !strings.Contains(model.err.Error(), "ended before the install finished") ||
		!strings.Contains(model.err.Error(), "offers to finish VM 9002") {
		t.Fatalf("ended unit: phase %v, err %v", model.phase, model.err)
	}

	writeProxmoxProgressFile(t, 9002,
		proxmoxApplianceProgress{Stage: "Run ISO installer", Percent: 0.6},
		proxmoxApplianceProgress{Stage: "Installation failed", Err: fmt.Errorf("boom: ISO installer failed at partition")},
	)
	model = pumpProxmoxProgress(t, followingProxmoxModel(t, host, 9002))
	if model.phase != proxmoxPhaseError || model.err.Error() != "boom: ISO installer failed at partition" {
		t.Fatalf("failed unit: phase %v, err %v", model.phase, model.err)
	}
}

func TestProxmoxUnitWritesProgressAndJournalLines(t *testing.T) {
	updates := make(chan proxmoxApplianceProgress, 4)
	updates <- proxmoxApplianceProgress{Stage: "Verify release", Detail: "Manifest and ISO verified", Percent: 0.35}
	updates <- proxmoxApplianceProgress{Stage: "Verify release", Detail: "Manifest and ISO verified", Percent: 0.35}
	updates <- proxmoxApplianceProgress{Stage: "Verify release", Detail: "Manifest and ISO verified", Percent: 0.35}
	updates <- proxmoxApplianceProgress{Stage: "Installation failed", Detail: "boom", Err: fmt.Errorf("boom")}
	close(updates)
	var file, journal bytes.Buffer
	err := writeProxmoxUnitProgress(&file, &journal, updates)
	if err == nil || err.Error() != "boom" {
		t.Fatalf("unit result %v, want the install's error", err)
	}
	lines := strings.Split(strings.TrimSpace(file.String()), "\n")
	var last proxmoxProgressRecord
	if len(lines) != 2 || json.Unmarshal([]byte(lines[1]), &last) != nil || last.Schema != proxmoxProgressSchema || !last.Done || last.Error != "boom" {
		t.Fatalf("progress file:\n%s", file.String())
	}
	if strings.Count(journal.String(), " 35% Verify release: Manifest and ISO verified") != 1 {
		t.Fatalf("journal lines:\n%s", journal.String())
	}
}

func TestStageProxmoxAnswerDeletesTheCacheCopy(t *testing.T) {
	dir := t.TempDir()
	cached := filepath.Join(dir, "cache", "youeye-v0.9.0", "youeye-answer-9002.iso")
	staged := filepath.Join(dir, "iso", "youeye-answer-9002-0123456789ab.iso")
	if err := os.MkdirAll(filepath.Dir(cached), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cached, []byte("erase authorisation and root password hash"), 0o600); err != nil {
		t.Fatal(err)
	}
	runner := &recordingProxmoxRunner{outputs: map[string]string{"pvesm path local:iso/youeye-answer-9002-0123456789ab.iso": staged}}
	volume, hostPath, err := stageProxmoxAnswer("local", cached, "youeye-answer-9002-0123456789ab.iso", runner)
	if err != nil {
		t.Fatal(err)
	}
	if volume != "local:iso/youeye-answer-9002-0123456789ab.iso" || hostPath != staged {
		t.Fatalf("staged %q at %q", volume, hostPath)
	}
	if _, err := os.Stat(cached); !os.IsNotExist(err) {
		t.Fatalf("the cache copy of the answer was kept after staging: %v", err)
	}
	if info, err := os.Stat(staged); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("staged answer: %v %v", info, err)
	}
}

// serveProxmoxSerial is a VM's serial console that sends lines to whoever connects.
func serveProxmoxSerial(t *testing.T, lines ...string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "yes")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			for _, line := range lines {
				fmt.Fprintln(conn, line)
			}
			time.Sleep(time.Second)
			conn.Close()
		}
	}()
	return path
}

func assertProxmoxAnswerGone(t *testing.T, host *fakeProxmoxHost, staged string) {
	t.Helper()
	host.mu.Lock()
	defer host.mu.Unlock()
	if _, ok := host.config["sata0"]; ok {
		t.Fatalf("the answer disc stayed attached: %v", host.config)
	}
	if _, ok := host.config["ide2"]; ok || host.config["boot"] != "order=scsi0" || host.running {
		t.Fatalf("the VM was not left off and booting its drive: running %v, %v", host.running, host.config)
	}
	if _, err := os.Stat(staged); !os.IsNotExist(err) {
		t.Fatalf("the staged answer was kept: %v", err)
	}
}

func runInstallerVMForTest(t *testing.T, ctx context.Context, host *fakeProxmoxHost) (string, error) {
	t.Helper()
	staged := filepath.Join(t.TempDir(), "youeye-answer-9002-0123456789ab.iso")
	if err := os.WriteFile(staged, []byte("answer"), 0o600); err != nil {
		t.Fatal(err)
	}
	config := proxmoxApplianceConfig{Operation: "create", VMID: 9002, Name: "youeye-9002", CPUCores: 4, RAMMiB: 8192, TargetStorage: "local-lvm", TargetDiskGiB: 64, Bridge: "vmbr0"}
	progress := make(chan proxmoxApplianceProgress, 256)
	_, err := runProxmoxInstallerVM(ctx, config, "YEIDISK9002", "local:iso/youeye.iso", "local:iso/youeye-answer-9002-0123456789ab.iso", staged, "youeye-v0.9.0", host, progress)
	return staged, err
}

func TestFailedOrTimedOutInstallRemovesTheAnswerDisc(t *testing.T) {
	useProxmoxUnitSeams(t)

	host := newFakeProxmoxHost(9002)
	proxmoxSerialSocketPath = func(int) string {
		return serveProxmoxSerial(t, `{"schema":"youeye.installer.progress.v1","state":"failed","stage":"partition","detail":"drive vanished","percent":0.3}`)
	}
	staged, err := runInstallerVMForTest(t, context.Background(), host)
	if err == nil || !strings.Contains(err.Error(), "failed at partition") {
		t.Fatalf("failed install: %v", err)
	}
	assertProxmoxAnswerGone(t, host, staged)
	if !containsString(host.callList(), "qm stop 9002") {
		t.Fatalf("a VM still running the failed installer was not stopped: %v", host.callList())
	}

	host = newFakeProxmoxHost(9002)
	proxmoxSerialSocketPath = func(int) string { return filepath.Join(t.TempDir(), "none") }
	proxmoxInstallTimeout = 30 * time.Millisecond
	staged, err = runInstallerVMForTest(t, context.Background(), host)
	if err == nil || !strings.Contains(err.Error(), "did not complete within") {
		t.Fatalf("timed-out install: %v", err)
	}
	assertProxmoxAnswerGone(t, host, staged)

	// A stopped unit (its context cancelled) ends the same way.
	host = newFakeProxmoxHost(9002)
	proxmoxInstallTimeout = time.Minute
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() { time.Sleep(20 * time.Millisecond); stop() }()
	staged, err = runInstallerVMForTest(t, ctx, host)
	if err == nil || !strings.Contains(err.Error(), "the install was stopped") {
		t.Fatalf("stopped install: %v", err)
	}
	assertProxmoxAnswerGone(t, host, staged)
}

func TestSweepRemovesStrayAnswerMediaOfNoActiveUnit(t *testing.T) {
	useProxmoxUnitSeams(t)
	dir := t.TempDir()
	iso := filepath.Join(dir, "template", "iso")
	cache := filepath.Join(dir, "cache")
	files := map[string]bool{ // path: kept
		filepath.Join(iso, "youeye-answer-9002-0123456789ab.iso"):               false,
		filepath.Join(iso, "youeye-answer-9003-0123456789ab.iso"):               true,
		filepath.Join(iso, "youeye-appliance-0123456789ab.iso"):                 true,
		filepath.Join(cache, "youeye-v0.9.0", "youeye-answer-9002.iso"):         false,
		filepath.Join(cache, "youeye-v0.9.0", "youeye-answer-9003.iso"):         true,
		filepath.Join(proxmoxInstallRunDir, "9002", "config-0123456789ab.json"): false,
		filepath.Join(proxmoxInstallRunDir, "9002", "config.json"):              false,
		filepath.Join(proxmoxInstallRunDir, "9003", "config-0123456789ab.json"): true,
		filepath.Join(proxmoxInstallRunDir, "9002", "progress.ndjson"):          true,
		filepath.Join(dir, "other", "youeye-answer-9002-0123456789ab.iso"):      true,
		filepath.Join(iso, "youeye-answer-9004-0123456789ab.iso"):               true, // its VM runs
		filepath.Join(iso, "youeye-answer-9005-0123456789ab.iso"):               true, // written just now
		filepath.Join(cache, "youeye-v0.9.0", "youeye-answer-9005.iso"):         true,
	}
	old := time.Now().Add(-time.Hour)
	for path := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(path, "9005") {
			if err := os.Chtimes(path, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	runner := &recordingProxmoxRunner{outputs: map[string]string{
		"pvesm list local --content iso": strings.Join([]string{
			"Volid                                           Format  Type     Size VMID",
			"local:iso/youeye-answer-9002-0123456789ab.iso   iso     iso      2048",
			"local:iso/youeye-answer-9003-0123456789ab.iso   iso     iso      2048",
			"local:iso/youeye-appliance-0123456789ab.iso     iso     iso  3000000",
			"local:iso/youeye-answer-9004-0123456789ab.iso   iso     iso      2048",
			"local:iso/youeye-answer-9005-0123456789ab.iso   iso     iso      2048",
		}, "\n"),
		"qm status 9002": "status: stopped",
		"qm status 9004": "status: running",
		"pvesm path local:iso/youeye-answer-9004-0123456789ab.iso": filepath.Join(iso, "youeye-answer-9004-0123456789ab.iso"),
		"pvesm path local:iso/youeye-answer-9005-0123456789ab.iso": filepath.Join(iso, "youeye-answer-9005-0123456789ab.iso"),
		"pvesm path local:iso/youeye-answer-9002-0123456789ab.iso": filepath.Join(iso, "youeye-answer-9002-0123456789ab.iso"),
		"pvesm path local:iso/youeye-answer-9003-0123456789ab.iso": filepath.Join(iso, "youeye-answer-9003-0123456789ab.iso"),
	}, errors: map[string]error{"qm status 9005": fmt.Errorf("does not exist")}}
	if err := sweepStrayProxmoxAnswerMedia([]string{"local"}, map[int]bool{9003: true}, cache, runner); err != nil {
		t.Fatal(err)
	}
	for path, kept := range files {
		_, err := os.Stat(path)
		if kept != (err == nil) {
			t.Fatalf("%s: kept %v, want %v", path, err == nil, kept)
		}
	}
	if containsString(runner.calls, "pvesm path local:iso/youeye-answer-9003-0123456789ab.iso") {
		t.Fatalf("the active install's answer was touched: %v", runner.calls)
	}
}

const halfDoneConfig = `boot: order=ide2;scsi0
cores: 4
description: YouEye appliance youeye-v0.6.23; one-drive ISO install.
ide2: local:iso/youeye-appliance-0123456789ab.iso,media=cdrom
name: youeye-%[1]d
sata0: local:iso/youeye-answer-%[1]d-0123456789ab.iso,media=cdrom,size=2M
scsi0: local-lvm:vm-%[1]d-disk-1,discard=on,iothread=1,size=128G,ssd=1,serial=YEIDISK%[1]dABCDEF`

func TestProxmoxHalfDoneInstallFromQmConfig(t *testing.T) {
	for _, tc := range []struct {
		name   string
		config string
		want   bool
	}{
		{"installed and powered off, media attached", fmt.Sprintf(halfDoneConfig, 9002), true},
		{"answer detached, still booting the installer ISO", "boot: order=ide2;scsi0\ndescription: YouEye appliance youeye-v0.9.0; one-drive ISO install.\nide2: local:iso/youeye-appliance-0123456789ab.iso,media=cdrom\nname: youeye-9002", true},
		{"installed box", "boot: order=scsi0\ndescription: YouEye appliance youeye-v0.9.0; one-drive ISO install.\nname: youeye-9002\nscsi0: local-lvm:vm-9002-disk-1,size=128G,serial=YEIDISK9002", false},
		{"another VM's answer", fmt.Sprintf("sata0: local:iso/youeye-answer-9003-0123456789ab.iso,media=cdrom\nboot: order=scsi0"), false},
		{"a foreign VM booting an ISO", "boot: order=ide2;scsi0\nide2: local:iso/debian.iso,media=cdrom\nname: debian", false},
	} {
		if got := proxmoxHalfDoneInstall(9002, parseProxmoxVMConfig(tc.config)); got != tc.want {
			t.Fatalf("%s: half-done %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestDiscoverPendingProxmoxInstallsFindsTheThreeStates(t *testing.T) {
	useProxmoxUnitSeams(t)
	configs := map[int]string{
		9101: fmt.Sprintf(halfDoneConfig, 9101), // stopped, no unit: finish
		9102: fmt.Sprintf(halfDoneConfig, 9102), // running, no unit: wait or clean up
		9103: "boot: order=scsi0\ndescription: YouEye appliance youeye-v0.9.0; one-drive ISO install.\nname: youeye-9103",
		9104: fmt.Sprintf(halfDoneConfig, 9104), // its unit runs: follow
	}
	outputs := map[string]string{
		"systemctl list-units --type=service --all --plain --no-legend youeye-install-*.service": "youeye-install-9104.service loaded active running YouEye install into VM 9104\n" +
			"youeye-install-9105.service loaded failed failed YouEye install into VM 9105",
		"qm status 9101": "status: stopped",
		"qm status 9102": "status: running",
	}
	for vmid, config := range configs {
		// The configuration files hold the description as a comment; qm config shows it as a key.
		file := strings.Replace(config, "description: ", "#", 1)
		if err := os.WriteFile(filepath.Join(proxmoxVMConfigDir, fmt.Sprintf("%d.conf", vmid)), []byte(file), 0o640); err != nil {
			t.Fatal(err)
		}
		outputs[fmt.Sprintf("qm config %d", vmid)] = config
	}
	runner := &recordingProxmoxRunner{outputs: outputs}
	active, err := activeProxmoxInstallUnits(runner)
	if err != nil {
		t.Fatal(err)
	}
	pending := discoverPendingProxmoxInstalls(active, runner)
	want := []proxmoxPendingInstall{
		{VMID: 9101, Name: "youeye-9101", State: proxmoxPendingStopped},
		{VMID: 9102, Name: "youeye-9102", State: proxmoxPendingAttached},
		{VMID: 9104, Name: "youeye-9104", State: proxmoxPendingRunning},
	}
	if !reflect.DeepEqual(pending, want) {
		t.Fatalf("pending installs %+v, want %+v", pending, want)
	}
	if containsString(runner.calls, "qm config 9103") {
		t.Fatalf("an installed box's configuration was read with qm: %v", runner.calls)
	}

	opts, _ := ParseOptions([]string{"proxmox"}, strings.NewReader(""), io.Discard)
	model := newProxmoxApplianceModel(opts)
	updated, _ := model.Update(proxmoxInventoryMsg{Inventory: proxmoxApplianceInventory{ImageStorages: []string{"local-lvm"}, ISOStorages: []string{"local"}, Bridges: []string{"vmbr0"}, NextVMID: 9106}, Pending: pending})
	model = updated.(proxmoxApplianceModel)
	var kinds []string
	for _, choice := range model.startChoices() {
		kinds = append(kinds, fmt.Sprintf("%s %d", choice.Kind, choice.VMID))
	}
	if strings.Join(kinds, ", ") != "finish 9101, finish 9102, clean 9102, follow 9104, quick 0, advanced 0" {
		t.Fatalf("first page rows: %v", kinds)
	}
	view := model.View()
	for _, text := range []string{"Finish installation of VM 9101 (youeye-9101)", "Stop VM 9102 (youeye-9102) and remove its installer media", "Follow the install into VM 9104", "nothing is erased"} {
		if !strings.Contains(view, text) {
			t.Fatalf("first page lacks %q:\n%s", text, view)
		}
	}
}

func halfDoneHost(t *testing.T, running bool) (*fakeProxmoxHost, string) {
	t.Helper()
	host := newFakeProxmoxHost(9002)
	host.exists = true
	host.running = running
	for key, value := range parseProxmoxVMConfig(fmt.Sprintf(halfDoneConfig, 9002)) {
		host.config[key] = value
	}
	answer := filepath.Join(t.TempDir(), "youeye-answer-9002-0123456789ab.iso")
	if err := os.WriteFile(answer, []byte("answer"), 0o600); err != nil {
		t.Fatal(err)
	}
	host.outputs["pvesm path local:iso/youeye-answer-9002-0123456789ab.iso"] = answer
	host.outputs["qm guest cmd 9002 ping"] = ""
	host.outputs["qm guest cmd 9002 network-get-interfaces"] = `[{"name":"eth0","ip-addresses":[{"ip-address":"192.0.2.7","ip-address-type":"ipv4"}]}]`
	host.outputs["qm guest exec 9002 --timeout 10 -- /bin/sh -c "+proxmoxDurableReadinessScript] = `{"exited":1,"exitcode":0}`
	return host, answer
}

func TestFinishProxmoxInstallBootsTheDriveInOrder(t *testing.T) {
	useProxmoxUnitSeams(t)
	host, answer := halfDoneHost(t, false)
	progress := make(chan proxmoxApplianceProgress, 64)
	if err := finishProxmoxInstall(context.Background(), 9002, host, progress); err != nil {
		t.Fatal(err)
	}
	close(progress)
	var last proxmoxApplianceProgress
	for update := range progress {
		last = update
	}
	if !last.Done || last.URL != "https://192.0.2.7:443/login" {
		t.Fatalf("finish ended with %+v", last)
	}
	var changes []string
	for _, call := range host.callList() {
		if strings.HasPrefix(call, "qm set") || strings.HasPrefix(call, "qm start") || strings.HasPrefix(call, "qm stop") ||
			strings.HasPrefix(call, "qm create") || strings.HasPrefix(call, "pvesm path") || strings.HasPrefix(call, "qm guest cmd 9002 ping") {
			changes = append(changes, call)
		}
	}
	want := []string{
		"qm set 9002 --delete sata0",
		"pvesm path local:iso/youeye-answer-9002-0123456789ab.iso",
		"qm set 9002 --delete ide2",
		"qm set 9002 --boot order=scsi0",
		"qm start 9002",
		"qm guest cmd 9002 ping",
	}
	if !reflect.DeepEqual(changes, want) {
		t.Fatalf("finish steps:\n%s\nwant:\n%s", strings.Join(changes, "\n"), strings.Join(want, "\n"))
	}
	if _, err := os.Stat(answer); !os.IsNotExist(err) {
		t.Fatalf("the answer file was kept: %v", err)
	}
}

func TestFinishProxmoxInstallWaitsForTheInstallerAndSaysReinstallWhenNeverReady(t *testing.T) {
	useProxmoxUnitSeams(t)
	host, _ := halfDoneHost(t, true)
	host.stopAfterStatus = 3
	delete(host.outputs, "qm guest cmd 9002 ping")
	proxmoxGuestStartupTimeout = 20 * time.Millisecond
	err := finishProxmoxInstall(context.Background(), 9002, host, make(chan proxmoxApplianceProgress, 64))
	if err == nil || !strings.Contains(err.Error(), "did not become ready, so its install did not finish: reinstall it") {
		t.Fatalf("never-ready finish: %v", err)
	}
	calls := host.callList()
	stop, start := -1, -1
	for index, call := range calls {
		if call == "qm stop 9002" {
			stop = index
		}
		if call == "qm start 9002" {
			start = index
		}
	}
	if stop >= 0 || start < 0 {
		t.Fatalf("finish stopped the installer instead of waiting, or never booted: %v", calls)
	}
	for _, call := range calls {
		if strings.HasPrefix(call, "qm create") || strings.Contains(call, "--sata0") || strings.Contains(call, "--ide2") {
			t.Fatalf("finish attached media or erased: %s", call)
		}
	}
}

func TestCleanUpProxmoxInstallStopsAndDoesNotBoot(t *testing.T) {
	useProxmoxUnitSeams(t)
	host, answer := halfDoneHost(t, true)
	if err := cleanUpProxmoxInstall(9002, host); err != nil {
		t.Fatal(err)
	}
	assertProxmoxAnswerGone(t, host, answer)
	if containsString(host.callList(), "qm start 9002") {
		t.Fatalf("clean-up started the VM: %v", host.callList())
	}
}

func TestFinishChoiceStartsAFinishUnit(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9101)
	opts, _ := ParseOptions([]string{"proxmox"}, strings.NewReader(""), io.Discard)
	model := newProxmoxApplianceModel(opts)
	model.runner = host
	updated, _ := model.Update(proxmoxInventoryMsg{Inventory: proxmoxApplianceInventory{ImageStorages: []string{"local-lvm"}, ISOStorages: []string{"local"}, Bridges: []string{"vmbr0"}, NextVMID: 9106},
		Pending: []proxmoxPendingInstall{{VMID: 9101, Name: "youeye-9101", State: proxmoxPendingStopped}}})
	model = updated.(proxmoxApplianceModel)
	updated, _ = model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	model = updated.(proxmoxApplianceModel)
	if model.phase != proxmoxPhaseProgress || model.followVMID != 9101 {
		t.Fatalf("finish choice: phase %v, following %d, err %v", model.phase, model.followVMID, model.err)
	}
	request, err := readProxmoxUnitRequest(startedProxmoxRequestPath(t, host))
	if err != nil || request.Action != proxmoxUnitActionFinish || request.Config.VMID != 9101 || request.Config.EraseConfirmed {
		t.Fatalf("finish request %+v, %v", request, err)
	}
}

func TestALosingSecondStartLeavesTheRunningUnitsProgress(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	first, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: proxmoxApplianceConfig{VMID: 9002}}, host)
	if err != nil {
		t.Fatal(err)
	}
	firstRequest := startedProxmoxRequestPath(t, host)
	if err := os.WriteFile(first, []byte("{\"schema\":\"youeye.proxmox.progress.v1\",\"stage\":\"Run ISO installer\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A second run read the state before the first unit was up, and systemd-run refuses it.
	host.setUnitState("inactive")
	host.mu.Lock()
	host.systemdRunFails = true
	host.mu.Unlock()
	if _, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: proxmoxApplianceConfig{VMID: 9002}}, host); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("the losing start: %v", err)
	}
	if raw, err := os.ReadFile(proxmoxInstallProgressPath(9002)); err != nil || !strings.Contains(string(raw), "Run ISO installer") {
		t.Fatalf("the running unit's progress was lost: %q, %v", raw, err)
	}
	entries, _ := os.ReadDir(proxmoxInstallDir(9002))
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if len(names) != 3 || !containsString(names, filepath.Base(first)) || !containsString(names, filepath.Base(firstRequest)) || !containsString(names, "progress.ndjson") {
		t.Fatalf("the run folder after a losing start: %v", names)
	}
	// The winning unit still reads its own request, with its own progress file.
	request, err := readProxmoxUnitRequest(firstRequest)
	if err != nil || request.Progress != first {
		t.Fatalf("the winning unit's request: %+v, %v", request, err)
	}
}

// startedProxmoxRequestPath is the request file the last systemd-run gave its unit.
func startedProxmoxRequestPath(t *testing.T, host *fakeProxmoxHost) string {
	t.Helper()
	calls := host.callList()
	for index := len(calls) - 1; index >= 0; index-- {
		if fields := strings.Fields(calls[index]); len(fields) > 2 && fields[0] == "systemd-run" && fields[len(fields)-2] == "--config" {
			return fields[len(fields)-1]
		}
	}
	t.Fatalf("no unit was started: %v", calls)
	return ""
}

func TestAStartThatCannotMoveTheLinkKeepsEarlierRuns(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	dir := proxmoxInstallDir(9002)
	earlier := filepath.Join(dir, "progress-0123456789ab.ndjson")
	if err := os.MkdirAll(filepath.Join(dir, "progress.ndjson", "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(earlier, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	progress, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: proxmoxApplianceConfig{VMID: 9002}}, host)
	if err != nil || progress == "" {
		t.Fatalf("a started unit whose link could not move: %q, %v", progress, err)
	}
	if _, err := os.Stat(earlier); err != nil {
		t.Fatalf("an earlier run's file went while the link still named it: %v", err)
	}
	if links, _ := filepath.Glob(filepath.Join(dir, ".progress-link*")); len(links) > 0 {
		t.Fatalf("a temporary link stayed: %v", links)
	}
}

func TestAFollowerStopsWhenANewerRunReplacesItsFile(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	first, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: proxmoxApplianceConfig{VMID: 9002}}, host)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(first, []byte("{\"schema\":\"youeye.proxmox.progress.v1\",\"stage\":\"Run ISO installer\",\"percent\":0.6}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	updates := followProxmoxInstall(context.Background(), 9002, "", host)
	if update := <-updates; update.Stage != "Run ISO installer" {
		t.Fatalf("first update %+v", update)
	}
	// The first unit was killed and a new run started within one follow interval, so the follower only ever sees
	// the unit active: the new run's start moves the link to its own file and deletes the first run's.
	second := filepath.Join(proxmoxInstallDir(9002), "progress-0123456789ab.ndjson")
	if err := os.WriteFile(second, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(proxmoxInstallDir(9002), ".progress-link-0123456789ab")
	if err := os.Symlink(filepath.Base(second), link); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(link, proxmoxInstallProgressPath(9002)); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(first); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(second, []byte("{\"schema\":\"youeye.proxmox.progress.v1\",\"stage\":\"YouEye is ready\",\"done\":true}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case update := <-updates:
		if update.Err == nil || !strings.Contains(update.Err.Error(), "ended before the install finished") {
			t.Fatalf("the follower of a replaced run went on with %+v", update)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the follower of a replaced run never stopped")
	}
}

func TestProxmoxUnitRequestKeepsItsProgressInTheRunFolder(t *testing.T) {
	useProxmoxUnitSeams(t)
	for _, progress := range []string{"/etc/cron.d/x", filepath.Join(proxmoxInstallRunDir, "9003", "progress-0123456789ab.ndjson"), filepath.Join(proxmoxInstallRunDir, "9002", "config.json")} {
		raw, _ := json.Marshal(proxmoxUnitRequest{Schema: proxmoxUnitRequestSchema, Action: proxmoxUnitActionInstall, Config: proxmoxApplianceConfig{VMID: 9002}, Progress: progress})
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readProxmoxUnitRequest(path); err == nil || !strings.Contains(err.Error(), "progress file") {
			t.Fatalf("progress %q was taken: %v", progress, err)
		}
	}
}

func TestProxmoxFollowerSaysNothingChangedWhenTheUnitNeverBegan(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	writeProxmoxProgressFile(t, 9002)
	model := pumpProxmoxProgress(t, followingProxmoxModel(t, host, 9002))
	if model.phase != proxmoxPhaseError || !strings.Contains(model.err.Error(), "ended before it began") ||
		!strings.Contains(model.err.Error(), "no VM was changed") {
		t.Fatalf("a unit with no record: phase %v, err %v", model.phase, model.err)
	}
}

func TestCleanUpLeavesAVMThatWasFinishedMeanwhile(t *testing.T) {
	useProxmoxUnitSeams(t)
	host, answer := halfDoneHost(t, true)
	// Another run finished it after this one listed it.
	delete(host.config, "sata0")
	delete(host.config, "ide2")
	host.config["boot"] = "order=scsi0"
	err := cleanUpProxmoxInstall(9002, host)
	if err == nil || !strings.Contains(err.Error(), "left as it is") {
		t.Fatalf("clean-up of a finished VM: %v", err)
	}
	if containsString(host.callList(), "qm stop 9002") || !host.running {
		t.Fatalf("clean-up stopped a finished box: %v", host.callList())
	}
	if _, err := os.Stat(answer); err != nil {
		t.Fatalf("clean-up removed a file of a VM it left: %v", err)
	}
}

func TestSweepKeepsAnswersOfAnotherClusterNodesVM(t *testing.T) {
	useProxmoxUnitSeams(t)
	iso := t.TempDir()
	answer := filepath.Join(iso, "youeye-answer-9007-0123456789ab.iso")
	stray := filepath.Join(iso, "youeye-answer-9008-0123456789ab.iso")
	old := time.Now().Add(-time.Hour)
	for _, path := range []string{answer, stray} {
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		os.Chtimes(path, old, old)
	}
	other := filepath.Join(proxmoxClusterNodesDir, "pve2", "qemu-server")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other, "9007.conf"), []byte("boot: order=ide2;scsi0\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	runner := &recordingProxmoxRunner{outputs: map[string]string{
		"pvesm list shared --content iso":                           "Volid Format Type Size VMID\nshared:iso/youeye-answer-9007-0123456789ab.iso iso iso 2048\nshared:iso/youeye-answer-9008-0123456789ab.iso iso iso 2048",
		"pvesm path shared:iso/youeye-answer-9007-0123456789ab.iso": answer,
		"pvesm path shared:iso/youeye-answer-9008-0123456789ab.iso": stray,
	}, errors: map[string]error{
		"qm status 9007": fmt.Errorf("Configuration file 'nodes/pve/qemu-server/9007.conf' does not exist"),
		"qm status 9008": fmt.Errorf("Configuration file 'nodes/pve/qemu-server/9008.conf' does not exist"),
	}}
	if err := sweepStrayProxmoxAnswerMedia([]string{"shared"}, nil, t.TempDir(), runner); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(answer); err != nil {
		t.Fatalf("another node's install lost its answer: %v", err)
	}
	if _, err := os.Stat(stray); !os.IsNotExist(err) {
		t.Fatalf("the answer of a VM no node has was kept: %v", err)
	}
}

func TestACreateIntoAnExistingVMIDLeavesThatVMAlone(t *testing.T) {
	useProxmoxUnitSeams(t)
	host := newFakeProxmoxHost(9002)
	host.exists, host.running = true, true
	host.config = map[string]string{"boot": "order=scsi0", "scsi0": "local-lvm:vm-9002-disk-0,size=32G", "ide2": "local:iso/debian.iso,media=cdrom"}
	before := fmt.Sprint(host.config)
	staged, err := runInstallerVMForTest(t, context.Background(), host)
	if err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("create into an existing VMID: %v", err)
	}
	for _, call := range host.callList() {
		if strings.HasPrefix(call, "qm stop") || strings.HasPrefix(call, "qm set") || strings.HasPrefix(call, "qm create") || strings.HasPrefix(call, "qm start") {
			t.Fatalf("another VM of that id was changed: %v", host.callList())
		}
	}
	if fmt.Sprint(host.config) != before || !host.running {
		t.Fatalf("VM 9002 changed: %v, running %v", host.config, host.running)
	}
	if _, err := os.Stat(staged); !os.IsNotExist(err) {
		t.Fatalf("this run's staged answer was kept: %v", err)
	}
}

func TestCleanupSaysSoWhenItCannotReadTheVM(t *testing.T) {
	staged := filepath.Join(t.TempDir(), "youeye-answer-9002-0123456789ab.iso")
	if err := os.WriteFile(staged, []byte("answer"), 0o600); err != nil {
		t.Fatal(err)
	}
	runner := &recordingProxmoxRunner{outputs: map[string]string{"qm config 9002": "cluster not ready - no quorum?"},
		errors: map[string]error{"qm config 9002": fmt.Errorf("exit status 255")}}
	err := cleanupProxmoxAnswerMedia(9002, "local:iso/youeye-answer-9002-0123456789ab.iso", staged, true, runner)
	if err == nil || !strings.Contains(err.Error(), "may still be attached") || !strings.Contains(err.Error(), "no quorum") {
		t.Fatalf("a clean-up that could not read VM 9002: %v", err)
	}
	if _, err := os.Stat(staged); !os.IsNotExist(err) {
		t.Fatalf("the staged answer was kept: %v", err)
	}
}

func TestEachRunNamesItsOwnAnswerDisc(t *testing.T) {
	first, err := proxmoxAnswerFilename(9002)
	if err != nil {
		t.Fatal(err)
	}
	second, _ := proxmoxAnswerFilename(9002)
	if first == second {
		t.Fatalf("two runs into VM 9002 share the answer name %s", first)
	}
	for _, name := range []string{first, second} {
		if proxmoxAnswerVolumeVMID("local:iso/"+name) != 9002 {
			t.Fatalf("%s is not an answer volume of VM 9002 for the sweep and the finish", name)
		}
	}
}

// A create into the id of a VM whose own install was cut while its installer ran (the VM runs, its answer disc is
// attached) is refused before anything is downloaded or staged: that VM and its answer stay as they are.
func TestACreateIntoAHalfDoneVMsIDIsRefusedBeforeStaging(t *testing.T) {
	useProxmoxUnitSeams(t)
	host, answer := halfDoneHost(t, true)
	other := filepath.Join(proxmoxClusterNodesDir, "pve", "qemu-server")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other, "9002.conf"), []byte(fmt.Sprintf(halfDoneConfig, 9002)), 0o640); err != nil {
		t.Fatal(err)
	}
	before := fmt.Sprint(host.config)
	config := proxmoxApplianceConfig{Operation: "create", VMID: 9002, Name: "youeye-9002", CPUCores: 4, RAMMiB: 8192,
		TargetStorage: "local-lvm", ISOStorage: "local", TargetDiskGiB: 64, Bridge: "vmbr0", Network: applianceAnswerNetwork{Mode: "dhcp"},
		EraseConfirmed: true, CacheRoot: t.TempDir()}
	inventory := proxmoxApplianceInventory{ImageStorages: []string{"local-lvm"}, ISOStorages: []string{"local"}, Bridges: []string{"vmbr0"}}
	progress := make(chan proxmoxApplianceProgress, 64)
	err := provisionProxmoxAppliance(context.Background(), config, inventory, host, nil, progress)
	if err == nil || !strings.Contains(err.Error(), "VMID 9002 already exists") {
		t.Fatalf("a create into a half-done VM's id: %v", err)
	}
	if calls := host.callList(); len(calls) > 0 {
		t.Fatalf("the refused create ran commands: %v", calls)
	}
	if fmt.Sprint(host.config) != before || !host.running {
		t.Fatalf("the half-done VM changed: %v, running %v", host.config, host.running)
	}
	if _, err := os.Stat(answer); err != nil {
		t.Fatalf("the half-done VM's answer went: %v", err)
	}
	// The text interface refuses it on the first page already, and so does a container's id.
	if err := os.MkdirAll(filepath.Join(proxmoxClusterNodesDir, "pve2", "lxc"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proxmoxClusterNodesDir, "pve2", "lxc", "9003.conf"), nil, 0o640); err != nil {
		t.Fatal(err)
	}
	config.VMID = 9003
	if err := refuseExistingProxmoxVMID(config); err == nil || !strings.Contains(err.Error(), "a container on node pve2") || strings.Contains(err.Error(), "reinstall") {
		t.Fatalf("a create into a container's id: %v", err)
	}
	config.VMID = 9002
	if err := refuseExistingProxmoxVMID(config); err == nil || !strings.Contains(err.Error(), "a VM on node pve") || !strings.Contains(err.Error(), "--operation reinstall") {
		t.Fatalf("a create into a VM's id says how to reinstall it: %v", err)
	}
	config.Operation = "reinstall"
	if err := refuseExistingProxmoxVMID(config); err != nil {
		t.Fatalf("a reinstall of an existing VM was refused: %v", err)
	}
}

func TestTheVMPageRefusesAnExistingVMID(t *testing.T) {
	useProxmoxUnitSeams(t)
	if err := os.MkdirAll(filepath.Join(proxmoxClusterNodesDir, "pve", "qemu-server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proxmoxClusterNodesDir, "pve", "qemu-server", "9002.conf"), nil, 0o640); err != nil {
		t.Fatal(err)
	}
	opts, _ := ParseOptions([]string{"proxmox", "--vmid", "9002"}, strings.NewReader(""), io.Discard)
	model := newProxmoxApplianceModel(opts)
	model.runner = newFakeProxmoxHost(9002)
	updated, _ := model.Update(proxmoxInventoryMsg{Inventory: proxmoxApplianceInventory{ImageStorages: []string{"local-lvm"}, ISOStorages: []string{"local"}, Bridges: []string{"vmbr0"}, NextVMID: 9004}})
	model = updated.(proxmoxApplianceModel)
	updated, _ = model.Update(tea.KeyMsg{Type: tea.KeyEnter}) // Quick install
	model = updated.(proxmoxApplianceModel)
	if model.phase != proxmoxPhaseAdvanced || model.page != 0 {
		t.Fatalf("Quick install did not open the VM page: phase %v, page %d", model.phase, model.page)
	}
	for press := 0; press < 6 && model.err == nil && model.page == 0; press++ {
		updated, _ = model.Update(tea.KeyMsg{Type: tea.KeyEnter})
		model = updated.(proxmoxApplianceModel)
	}
	if model.page != 0 || model.err == nil || !strings.Contains(model.err.Error(), "VMID 9002 already exists") {
		t.Fatalf("the VM page took an existing VMID: page %d, err %v", model.page, model.err)
	}
}
