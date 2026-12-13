package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// An install on a Proxmox host runs in its own systemd unit, youeye-install-<vmid>, from the erase confirmation
// to the box's first boot. A closed window (the web shell sends SIGHUP) or Ctrl+C ends only the screen, or the
// silent run's output, that follows the unit's progress file; the install goes on. A later run finds an install
// that stopped half-way (its answer disc still attached) and offers to finish it.

const (
	proxmoxUnitRequestSchema = "youeye.proxmox.install-unit.v1"
	proxmoxProgressSchema    = "youeye.proxmox.progress.v1"
	proxmoxUnitActionInstall = "install"
	proxmoxUnitActionFinish  = "finish"
	proxmoxDefaultCacheRoot  = "/var/cache/youeye-installer/releases"
)

// Seams for tests: where the unit keeps its request and progress, where Proxmox keeps VM configurations, how
// often a follower looks, and the installer the unit runs.
var (
	proxmoxInstallRunDir       = "/run/youeye-installer"
	proxmoxVMConfigDir         = "/etc/pve/qemu-server"
	proxmoxClusterNodesDir     = "/etc/pve/nodes"
	proxmoxFollowInterval      = time.Second
	proxmoxInstallerExecutable = os.Executable
	proxmoxSweepMinAge         = 10 * time.Minute
)

// proxmoxUnitRequest is what the unit carries out: a confirmed install, or finishing a half-done one.
type proxmoxUnitRequest struct {
	Schema string                 `json:"schema"`
	Action string                 `json:"action"`
	Config proxmoxApplianceConfig `json:"config"`
	// Progress is this run's own progress file; progress.ndjson points at the latest run's.
	Progress string `json:"progress"`
}

// proxmoxUnitEnvironment is what the unit keeps of the starting shell's environment: a systemd unit starts with
// none of it, and the release downloads need the host's proxy and CA settings.
var proxmoxUnitEnvironment = []string{
	"YOUEYE_RELEASE_CACHE", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
	"ALL_PROXY", "all_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
}

// proxmoxProgressRecord is one progress line: in the unit's progress file and on a silent run's stdout.
type proxmoxProgressRecord struct {
	Schema  string  `json:"schema"`
	Stage   string  `json:"stage"`
	Detail  string  `json:"detail"`
	Percent float64 `json:"percent"`
	Done    bool    `json:"done"`
	URL     string  `json:"url,omitempty"`
	Error   string  `json:"error,omitempty"`
}

func proxmoxInstallUnit(vmid int) string {
	return fmt.Sprintf("youeye-install-%d", vmid)
}

func proxmoxInstallDir(vmid int) string {
	return filepath.Join(proxmoxInstallRunDir, strconv.Itoa(vmid))
}

// proxmoxInstallRequestPath is one run's request: each start writes its own, so a start that loses a race never
// touches the request of the unit that won it.
func proxmoxInstallRequestPath(vmid int, runID string) string {
	return filepath.Join(proxmoxInstallDir(vmid), "config-"+runID+".json")
}

// proxmoxUnitPathEnvironment are the variables that name files: the unit runs in /, so relative ones are made
// absolute.
var proxmoxUnitPathEnvironment = map[string]bool{"YOUEYE_RELEASE_CACHE": true, "SSL_CERT_FILE": true, "SSL_CERT_DIR": true}

// proxmoxInstallProgressPath points at the latest run's progress file.
func proxmoxInstallProgressPath(vmid int) string {
	return filepath.Join(proxmoxInstallDir(vmid), "progress.ndjson")
}

var proxmoxRunProgressPattern = regexp.MustCompile(`^progress-[0-9a-f]{12}\.ndjson$`)

// proxmoxInstallWatchHint is how a person follows the install without the installer's screen.
func proxmoxInstallWatchHint(vmid int) string {
	return "journalctl -fu " + proxmoxInstallUnit(vmid)
}

// proxmoxInstallUnitState is the unit's ActiveState; a unit that is starting, running or stopping (its cleanup
// still runs) counts as active.
func proxmoxInstallUnitState(vmid int, runner proxmoxCommandRunner) (string, bool) {
	// is-active exits non-zero for a unit that is not active; its output still names the state.
	output, _ := runner.Run("systemctl", "is-active", proxmoxInstallUnit(vmid)+".service")
	state := strings.TrimSpace(output)
	return state, proxmoxUnitStateActive(state)
}

func proxmoxUnitStateActive(state string) bool {
	switch state {
	case "active", "activating", "deactivating", "reloading", "refreshing":
		return true
	}
	return false
}

// activeProxmoxInstallUnits lists the VM ids whose install unit is active.
func activeProxmoxInstallUnits(runner proxmoxCommandRunner) (map[int]bool, error) {
	output, err := runner.Run("systemctl", "list-units", "--type=service", "--all", "--plain", "--no-legend", "youeye-install-*.service")
	if err != nil {
		return nil, fmt.Errorf("list running YouEye installs: %w: %s", err, clip(output, 300))
	}
	active := make(map[int]bool)
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 || !proxmoxUnitStateActive(fields[2]) {
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(fields[0], "youeye-install-"), ".service")
		if vmid, err := strconv.Atoi(name); err == nil && vmid > 0 {
			active[vmid] = true
		}
	}
	return active, nil
}

// startProxmoxInstallUnit writes the request (0600 in a 0700 folder: it may hold the root password hash; the unit
// deletes it once read) and starts the unit that carries it out; it returns the run's own progress file. A unit
// already active for the VM refuses a second start, and so does systemd-run itself for a unit of that name. Each run
// writes its own progress file, so a start that loses that race never touches the running unit's.
func startProxmoxInstallUnit(request proxmoxUnitRequest, runner proxmoxCommandRunner) (string, error) {
	vmid := request.Config.VMID
	unit := proxmoxInstallUnit(vmid)
	if state, active := proxmoxInstallUnitState(vmid, runner); active {
		return "", fmt.Errorf("an install into VM %d is already running (%s is %s); follow it with %s", vmid, unit, state, proxmoxInstallWatchHint(vmid))
	}
	executable, err := proxmoxInstallerExecutable()
	if err != nil {
		return "", fmt.Errorf("find the installer to run in %s: %w", unit, err)
	}
	// The unit runs in /: a keys file given relative to the shell's folder is made absolute here.
	if keys := strings.TrimSpace(request.Config.SSHKeysPath); keys != "" && !filepath.IsAbs(keys) {
		if request.Config.SSHKeysPath, err = filepath.Abs(keys); err != nil {
			return "", fmt.Errorf("resolve the SSH keys file %q: %w", keys, err)
		}
	}
	runID, err := newApplianceTransactionID()
	if err != nil {
		return "", err
	}
	dir := proxmoxInstallDir(vmid)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("create %s: %w", dir, err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", fmt.Errorf("protect %s: %w", dir, err)
	}
	runID = runID[:12]
	progressPath := filepath.Join(dir, "progress-"+runID+".ndjson")
	progressFile, err := os.OpenFile(progressPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", fmt.Errorf("create the install progress file: %w", err)
	}
	progressFile.Close()
	request.Schema = proxmoxUnitRequestSchema
	request.Progress = progressPath
	raw, err := json.Marshal(request)
	if err != nil {
		os.Remove(progressPath)
		return "", fmt.Errorf("encode the install request: %w", err)
	}
	requestPath := proxmoxInstallRequestPath(vmid, runID)
	if err := writeFileAtomic(requestPath, raw, 0o600); err != nil {
		os.Remove(progressPath)
		return "", fmt.Errorf("write the install request: %w", err)
	}
	args := []string{
		"--unit=" + unit, "--collect", "--quiet",
		fmt.Sprintf("--description=YouEye install into VM %d", vmid),
		// Only the installer gets the stop signal: it stops the VM and removes the answer disc itself before
		// anything else is killed. At shutdown it stops before the cluster file system that qm needs.
		"--property=KillMode=mixed", "--property=TimeoutStopSec=180", "--property=After=pve-cluster.service",
	}
	for _, name := range proxmoxUnitEnvironment {
		value := strings.TrimSpace(os.Getenv(name))
		if value == "" {
			continue
		}
		if proxmoxUnitPathEnvironment[name] && !filepath.IsAbs(value) {
			if absolute, err := filepath.Abs(value); err == nil {
				value = absolute
			}
		}
		args = append(args, "--setenv="+name+"="+value)
	}
	args = append(args, executable, "proxmox", "--silent", "--yes", "--config", requestPath)
	if output, err := runner.Run("systemd-run", args...); err != nil {
		os.Remove(requestPath)
		os.Remove(progressPath)
		return "", fmt.Errorf("start the install unit %s: %w: %s", unit, err, clip(output, 300))
	}
	// Followers that start later read progress.ndjson: it now points at this run, and earlier runs' files go (a
	// follower of an earlier run then sees its file replaced and stops). When the link can't be replaced, the old
	// link goes and the old files stay: a later follower finds no progress rather than an earlier run's.
	link := filepath.Join(dir, ".progress-link-"+runID)
	err = os.Symlink(filepath.Base(progressPath), link)
	if err == nil {
		err = os.Rename(link, proxmoxInstallProgressPath(vmid))
	}
	if err != nil {
		os.Remove(link)
		os.Remove(proxmoxInstallProgressPath(vmid))
		return progressPath, nil
	}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, entry := range entries {
			if proxmoxRunProgressPattern.MatchString(entry.Name()) && entry.Name() != filepath.Base(progressPath) {
				os.Remove(filepath.Join(dir, entry.Name()))
			}
		}
	}
	return progressPath, nil
}

func writeFileAtomic(path string, raw []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}

// readProxmoxUnitRequest reads the unit's request and deletes the file at once.
func readProxmoxUnitRequest(path string) (proxmoxUnitRequest, error) {
	raw, readErr := os.ReadFile(path)
	removeErr := removeFileIfPresent(path, "remove the install request")
	if readErr != nil {
		return proxmoxUnitRequest{}, fmt.Errorf("read the install request: %w", readErr)
	}
	if removeErr != nil {
		return proxmoxUnitRequest{}, removeErr
	}
	var request proxmoxUnitRequest
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return proxmoxUnitRequest{}, fmt.Errorf("decode the install request: %w", err)
	}
	if request.Schema != proxmoxUnitRequestSchema {
		return proxmoxUnitRequest{}, fmt.Errorf("the install request has schema %q, not %q", request.Schema, proxmoxUnitRequestSchema)
	}
	if request.Action != proxmoxUnitActionInstall && request.Action != proxmoxUnitActionFinish {
		return proxmoxUnitRequest{}, fmt.Errorf("the install request asks for %q", request.Action)
	}
	if request.Config.VMID < 100 || request.Config.VMID > 999999999 {
		return proxmoxUnitRequest{}, fmt.Errorf("the install request names VM %d", request.Config.VMID)
	}
	if request.Progress == "" {
		request.Progress = proxmoxInstallProgressPath(request.Config.VMID)
	} else if filepath.Dir(request.Progress) != proxmoxInstallDir(request.Config.VMID) || !proxmoxRunProgressPattern.MatchString(filepath.Base(request.Progress)) {
		return proxmoxUnitRequest{}, fmt.Errorf("the install request's progress file %q is not in %s", request.Progress, proxmoxInstallDir(request.Config.VMID))
	}
	return request, nil
}

// runProxmoxInstallUnit is the unit's own run. Its progress goes to the progress file (for the followers) and as
// plain lines to stdout (the unit's journal). A stop (SIGTERM), or a hang-up, cancels the install, whose cleanup
// then stops the VM and removes the answer disc.
func runProxmoxInstallUnit(requestPath string) error {
	request, err := readProxmoxUnitRequest(requestPath)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(request.Progress, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return fmt.Errorf("open the install progress file: %w", err)
	}
	defer file.Close()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer stop()
	progress := make(chan proxmoxApplianceProgress, 32)
	go runProxmoxUnitRequest(ctx, request, execProxmoxCommandRunner{}, progress)
	return writeProxmoxUnitProgress(file, os.Stdout, progress)
}

func runProxmoxUnitRequest(ctx context.Context, request proxmoxUnitRequest, runner proxmoxCommandRunner, progress chan<- proxmoxApplianceProgress) {
	defer close(progress)
	var err error
	switch request.Action {
	case proxmoxUnitActionInstall:
		var inventory proxmoxApplianceInventory
		if inventory, err = discoverProxmoxApplianceInventory(runner); err == nil {
			err = provisionProxmoxAppliance(ctx, request.Config, inventory, runner, applianceHTTPClient(), progress)
		}
	case proxmoxUnitActionFinish:
		err = finishProxmoxInstall(ctx, request.Config.VMID, runner, progress)
	}
	if err != nil {
		if ctx.Err() != nil && !strings.Contains(err.Error(), "stopped") {
			err = fmt.Errorf("the install was stopped: %w", err)
		}
		progress <- proxmoxApplianceProgress{Stage: "Installation failed", Detail: err.Error(), Err: err, Done: true}
	}
}

// writeProxmoxUnitProgress writes every update as a record to the progress file and as a line to the journal; it
// returns the install's error, if it ended with one.
func writeProxmoxUnitProgress(file, journal io.Writer, progress <-chan proxmoxApplianceProgress) error {
	encoder := json.NewEncoder(file)
	var result error
	var last proxmoxProgressRecord
	for update := range progress {
		// The guest repeats its current stage on the serial console while a step runs: one line each is enough.
		record := proxmoxProgressRecordOf(update)
		if record == last {
			continue
		}
		last = record
		if err := encoder.Encode(record); err != nil {
			result = errors.Join(result, fmt.Errorf("write install progress: %w", err))
		}
		line := fmt.Sprintf("%3d%% %s", int(update.Percent*100), update.Stage)
		if update.Detail != "" {
			line += ": " + update.Detail
		}
		fmt.Fprintln(journal, line)
		if update.Err != nil {
			result = errors.Join(result, update.Err)
		}
	}
	return result
}

func proxmoxProgressRecordOf(update proxmoxApplianceProgress) proxmoxProgressRecord {
	record := proxmoxProgressRecord{
		Schema: proxmoxProgressSchema, Stage: update.Stage, Detail: update.Detail,
		Percent: update.Percent, Done: update.Done, URL: update.URL,
	}
	if update.Err != nil {
		record.Error = update.Err.Error()
		record.Done = true
	}
	return record
}

// followProxmoxInstall sends the unit's progress, from the start of its progress file (path; "" for the latest
// run's), until a record ends the install or the unit has ended without one (killed, or the host lost power): then
// the last update is an error that says how to go on. Cancelling ctx stops following, never the install.
func followProxmoxInstall(ctx context.Context, vmid int, path string, runner proxmoxCommandRunner) <-chan proxmoxApplianceProgress {
	updates := make(chan proxmoxApplianceProgress, 32)
	if path == "" {
		path = proxmoxInstallProgressPath(vmid)
	}
	reader := proxmoxProgressReader{path: path}
	interval := proxmoxFollowInterval
	go func() {
		defer close(updates)
		defer reader.close()
		send := func(update proxmoxApplianceProgress) bool {
			select {
			case updates <- update:
				return true
			case <-ctx.Done():
				return false
			}
		}
		seen := false
		for {
			// The state is read before the file: once the unit has ended, its last line is in the file.
			_, active := proxmoxInstallUnitState(vmid, runner)
			for _, update := range reader.next() {
				seen = true
				if !send(update) || update.Done || update.Err != nil {
					return
				}
			}
			// A newer run's start replaced this run's file: the unit that wrote it has ended.
			if !active || reader.replaced {
				unit := proxmoxInstallUnit(vmid)
				err := fmt.Errorf("the install unit %s ended before the install finished (see journalctl -u %s); run the installer again: it offers to finish VM %d", unit, unit, vmid)
				if !seen {
					// Every run reports progress before it changes a VM.
					err = fmt.Errorf("the install unit %s ended before it began (see journalctl -u %s); no VM was changed", unit, unit)
				}
				send(proxmoxApplianceProgress{Stage: "Installation stopped", Detail: err.Error(), Err: err, Done: true})
				return
			}
			if sleepContext(ctx, interval) != nil {
				return
			}
		}
	}()
	return updates
}

// proxmoxProgressReader reads the records added to a progress file since its last read.
// It keeps the file it first opened (through the link, that run's own), so it never reads on in a later run's file;
// replaced says that file is no longer the one at path (deleted, or the link moved on to a newer run).
type proxmoxProgressReader struct {
	path     string
	file     *os.File
	partial  []byte
	replaced bool
}

func (reader *proxmoxProgressReader) close() {
	if reader.file != nil {
		reader.file.Close()
	}
}

func (reader *proxmoxProgressReader) next() []proxmoxApplianceProgress {
	if reader.file == nil {
		file, err := os.Open(reader.path)
		if err != nil {
			return nil
		}
		reader.file = file
	}
	raw, err := io.ReadAll(reader.file)
	if err != nil {
		return nil
	}
	if held, err := reader.file.Stat(); err == nil {
		current, err := os.Stat(reader.path)
		reader.replaced = err != nil || !os.SameFile(held, current)
	}
	raw = append(reader.partial, raw...)
	reader.partial = nil
	var updates []proxmoxApplianceProgress
	for len(raw) > 0 {
		end := bytes.IndexByte(raw, '\n')
		if end < 0 {
			// The unit is still writing this line.
			reader.partial = append([]byte(nil), raw...)
			break
		}
		line := raw[:end]
		raw = raw[end+1:]
		var record proxmoxProgressRecord
		if json.Unmarshal(line, &record) != nil || record.Schema != proxmoxProgressSchema {
			continue
		}
		update := proxmoxApplianceProgress{Stage: record.Stage, Detail: record.Detail, Percent: record.Percent, Done: record.Done, URL: record.URL}
		if record.Error != "" {
			update.Err = errors.New(record.Error)
		}
		updates = append(updates, update)
	}
	return updates
}

// Pending installs found when the installer starts.
const (
	proxmoxPendingRunning  = "running"  // its unit is active: follow it
	proxmoxPendingStopped  = "stopped"  // no unit, the VM is off with its installer media: finish it
	proxmoxPendingAttached = "attached" // no unit, the VM still runs the installer: wait for it, or stop and clean up
)

type proxmoxPendingInstall struct {
	VMID  int
	Name  string
	State string
}

var proxmoxAnswerVolumePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*:iso/youeye-answer-([0-9]+)-[0-9a-f]{12}\.iso$`)

// proxmoxAnswerVolumeVMID is the VM id an answer disc's volume was made for (0 when it is not one).
func proxmoxAnswerVolumeVMID(volume string) int {
	match := proxmoxAnswerVolumePattern.FindStringSubmatch(strings.TrimSpace(volume))
	if match == nil {
		return 0
	}
	vmid, _ := strconv.Atoi(match[1])
	return vmid
}

// proxmoxHalfDoneInstall says whether a VM's configuration (qm config) is an install no cleanup ended: its answer
// disc is still attached, or it still boots the installer ISO under the YouEye description.
func proxmoxHalfDoneInstall(vmid int, config map[string]string) bool {
	volume, _, _ := strings.Cut(config["sata0"], ",")
	if proxmoxAnswerVolumeVMID(volume) == vmid {
		return true
	}
	return strings.HasPrefix(config["boot"], "order=ide2;") && parseProxmoxRecordedRelease(config["description"]) != ""
}

// discoverPendingProxmoxInstalls lists the installs a run may follow or finish: every active install unit, and
// every VM a half-done install left (found in the VM configurations, then read with qm config).
func discoverPendingProxmoxInstalls(active map[int]bool, runner proxmoxCommandRunner) []proxmoxPendingInstall {
	var pending []proxmoxPendingInstall
	for vmid := range active {
		pending = append(pending, proxmoxPendingInstall{VMID: vmid, State: proxmoxPendingRunning})
	}
	entries, _ := os.ReadDir(proxmoxVMConfigDir)
	for _, entry := range entries {
		vmid, err := strconv.Atoi(strings.TrimSuffix(entry.Name(), ".conf"))
		if err != nil || !strings.HasSuffix(entry.Name(), ".conf") || active[vmid] {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(proxmoxVMConfigDir, entry.Name()))
		if err != nil || !bytes.Contains(raw, []byte("youeye-answer-")) && !bytes.Contains(raw, []byte("order=ide2;")) {
			continue
		}
		state, name, ok := classifyProxmoxPendingVM(vmid, runner)
		if ok {
			pending = append(pending, proxmoxPendingInstall{VMID: vmid, Name: name, State: state})
		}
	}
	for index := range pending {
		if pending[index].Name == "" {
			if raw, err := runner.Run("qm", "config", strconv.Itoa(pending[index].VMID)); err == nil {
				pending[index].Name = parseProxmoxVMConfig(raw)["name"]
			}
		}
	}
	sort.Slice(pending, func(i, j int) bool { return pending[i].VMID < pending[j].VMID })
	return pending
}

func classifyProxmoxPendingVM(vmid int, runner proxmoxCommandRunner) (string, string, bool) {
	raw, err := runner.Run("qm", "config", strconv.Itoa(vmid))
	if err != nil {
		return "", "", false
	}
	config := parseProxmoxVMConfig(raw)
	if !proxmoxHalfDoneInstall(vmid, config) {
		return "", "", false
	}
	status, err := runner.Run("qm", "status", strconv.Itoa(vmid))
	if err != nil {
		return "", "", false
	}
	if strings.Contains(status, "stopped") {
		return proxmoxPendingStopped, config["name"], true
	}
	return proxmoxPendingAttached, config["name"], true
}

// sweepStrayProxmoxAnswerMedia deletes the answer discs and install requests no install owns: on the ISO storages,
// in the release cache and in the units' folder. It runs at every start; a half-done VM that still names its answer
// disc then cannot start from it by hand. It keeps what a VM id with an active unit owns, the answer disc of a
// running VM (an install by an older installer, which has no unit, or a failed one still showing its error: its own
// clean-up removes it) and anything written in the last proxmoxSweepMinAge (an install starting right now).
func sweepStrayProxmoxAnswerMedia(isoStorages []string, active map[int]bool, cacheRoot string, runner proxmoxCommandRunner) error {
	var sweepErr error
	remove := func(path, what string) {
		if info, err := os.Stat(path); err != nil || time.Since(info.ModTime()) < proxmoxSweepMinAge {
			return
		}
		sweepErr = errors.Join(sweepErr, removeFileIfPresent(path, what))
	}
	for _, storage := range isoStorages {
		output, err := runner.Run("pvesm", "list", storage, "--content", "iso")
		if err != nil {
			sweepErr = errors.Join(sweepErr, fmt.Errorf("list ISO storage %s: %w", storage, err))
			continue
		}
		for _, line := range strings.Split(output, "\n") {
			fields := strings.Fields(line)
			if len(fields) == 0 || !strings.HasPrefix(fields[0], storage+":") {
				continue
			}
			vmid := proxmoxAnswerVolumeVMID(fields[0])
			if vmid == 0 || active[vmid] {
				continue
			}
			if status, err := runner.Run("qm", "status", strconv.Itoa(vmid)); err == nil && !strings.Contains(status, "stopped") {
				continue
			} else if err != nil {
				// Not a VM of this node: on shared ISO storage it may be another node's install.
				if others, _ := filepath.Glob(filepath.Join(proxmoxClusterNodesDir, "*", "qemu-server", strconv.Itoa(vmid)+".conf")); len(others) > 0 {
					continue
				}
			}
			path, err := runner.Run("pvesm", "path", fields[0])
			path = strings.TrimSpace(path)
			if err != nil || !filepath.IsAbs(path) {
				sweepErr = errors.Join(sweepErr, fmt.Errorf("resolve %s: %w", fields[0], err))
				continue
			}
			remove(path, "remove stray answer media "+fields[0])
		}
	}
	cached, _ := filepath.Glob(filepath.Join(cacheRoot, "*", "youeye-answer-*.iso"))
	for _, path := range cached {
		vmid, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(filepath.Base(path), "youeye-answer-"), ".iso"))
		if err != nil || active[vmid] {
			continue
		}
		remove(path, "remove stray answer media cache")
	}
	requests, _ := filepath.Glob(filepath.Join(proxmoxInstallRunDir, "*", "config*.json"))
	for _, path := range requests {
		vmid, err := strconv.Atoi(filepath.Base(filepath.Dir(path)))
		if err != nil || active[vmid] {
			continue
		}
		remove(path, "remove a stale install request")
	}
	return sweepErr
}

// prepareProxmoxInstallerStart runs at every start of the installer on a Proxmox host: it deletes stray answer
// discs and lists the installs to follow or finish.
func prepareProxmoxInstallerStart(inventory proxmoxApplianceInventory, cacheRoot string, runner proxmoxCommandRunner) ([]proxmoxPendingInstall, error) {
	active, err := activeProxmoxInstallUnits(runner)
	if err != nil {
		return nil, err
	}
	sweepErr := sweepStrayProxmoxAnswerMedia(inventory.ISOStorages, active, cacheRoot, runner)
	return discoverPendingProxmoxInstalls(active, runner), sweepErr
}

// finishProxmoxInstall completes an install whose VM kept its installer media: it waits while the VM still runs
// the installer, then detaches both discs, deletes the answer, boots the drive and waits for the box to be ready.
// Nothing is erased: a drive whose install did not finish never gets ready, and the error says to reinstall.
func finishProxmoxInstall(ctx context.Context, vmid int, runner proxmoxCommandRunner, progress chan<- proxmoxApplianceProgress) error {
	id := strconv.Itoa(vmid)
	raw, err := runner.Run("qm", "config", id)
	if err != nil {
		return fmt.Errorf("read VM %d: %w", vmid, err)
	}
	if !proxmoxHalfDoneInstall(vmid, parseProxmoxVMConfig(raw)) {
		return fmt.Errorf("VM %d has no installer media attached; there is no install to finish", vmid)
	}
	status, err := runner.Run("qm", "status", id)
	if err != nil {
		return fmt.Errorf("read VM %d status: %w", vmid, err)
	}
	if !strings.Contains(status, "stopped") {
		emitProxmoxProgress(progress, "Wait for the ISO installer", fmt.Sprintf("VM %d still runs the installer; it powers off when it has finished", vmid), 0.60)
		if err := waitForProxmoxInstallerPowerOff(ctx, vmid, runner, progress); err != nil {
			return err
		}
	}
	emitProxmoxProgress(progress, "Boot installed appliance", "Detaching installer media and booting the installation drive", 0.90)
	if err := detachProxmoxInstallMedia(vmid, runner); err != nil {
		return err
	}
	if output, err := runner.Run("qm", "start", id); err != nil {
		return fmt.Errorf("start the installed appliance: %w: %s", err, clip(output, 300))
	}
	setupURL, err := waitForProxmoxBootedAppliance(ctx, vmid, runner, progress)
	if err != nil {
		return fmt.Errorf("%w. VM %d did not become ready, so its install did not finish: reinstall it (Advanced, operation Reinstall)", err, vmid)
	}
	progress <- proxmoxApplianceProgress{Stage: "YouEye is ready", Detail: setupURL, Percent: 1, Done: true, URL: setupURL}
	return nil
}

// waitForProxmoxInstallerPowerOff waits, up to the install's own limit, for a VM running the ISO installer to power
// off. Its records on the serial console show the progress; a failure record ends the wait.
func waitForProxmoxInstallerPowerOff(ctx context.Context, vmid int, runner proxmoxCommandRunner, progress chan<- proxmoxApplianceProgress) error {
	waitCtx, cancel := context.WithTimeout(ctx, proxmoxInstallTimeout)
	defer cancel()
	serial := make(chan applianceProgressRecord, 16)
	go streamProxmoxSerialProgress(waitCtx, proxmoxSerialSocketPath(vmid), serial)
	ticker := time.NewTicker(proxmoxInstallerStatusInterval)
	defer ticker.Stop()
	for {
		select {
		case <-waitCtx.Done():
			if errors.Is(waitCtx.Err(), context.DeadlineExceeded) {
				return fmt.Errorf("VM %d still ran the installer after %s; stop it and reinstall", vmid, proxmoxInstallTimeout)
			}
			return fmt.Errorf("the wait for VM %d was stopped; its installer media are still attached", vmid)
		case record, ok := <-serial:
			if !ok {
				serial = nil
				continue
			}
			if _, err := handleProxmoxInstallerRecord(record, vmid, progress); err != nil {
				return fmt.Errorf("ISO installer failed at %s: %s; stop VM %d and reinstall", record.Stage, record.Detail, vmid)
			}
		case <-ticker.C:
			status, err := runner.Run("qm", "status", strconv.Itoa(vmid))
			if err != nil {
				return fmt.Errorf("read VM %d status: %w", vmid, err)
			}
			if strings.Contains(status, "stopped") {
				return nil
			}
		}
	}
}

// detachProxmoxInstallMedia removes the installer ISO and the answer disc from a stopped VM, deletes the answer file
// and boots the VM from its drive.
func detachProxmoxInstallMedia(vmid int, runner proxmoxCommandRunner) error {
	id := strconv.Itoa(vmid)
	raw, err := runner.Run("qm", "config", id)
	if err != nil {
		return fmt.Errorf("read VM %d: %w", vmid, err)
	}
	config := parseProxmoxVMConfig(raw)
	answerVolume, _, _ := strings.Cut(config["sata0"], ",")
	var detachErr error
	if _, ok := config["sata0"]; ok {
		if output, err := runner.Run("qm", "set", id, "--delete", "sata0"); err != nil {
			return fmt.Errorf("detach the answer disc: %w: %s", err, clip(output, 300))
		}
	}
	if proxmoxAnswerVolumeVMID(answerVolume) == vmid {
		if path, err := runner.Run("pvesm", "path", answerVolume); err == nil && filepath.IsAbs(strings.TrimSpace(path)) {
			detachErr = removeFileIfPresent(strings.TrimSpace(path), "remove sensitive staged answer media")
		}
	}
	if err := restoreProxmoxDriveBoot(vmid, runner); err != nil {
		return errors.Join(detachErr, err)
	}
	return detachErr
}

// cleanUpProxmoxInstall stops a VM a half-done install left running the installer and removes its installer media;
// the install did not finish, so the VM is not started.
func cleanUpProxmoxInstall(vmid int, runner proxmoxCommandRunner) error {
	id := strconv.Itoa(vmid)
	if state, active := proxmoxInstallUnitState(vmid, runner); active {
		return fmt.Errorf("an install into VM %d is running (%s); follow it instead", vmid, state)
	}
	// The list may be old: another run may have finished this VM meanwhile.
	raw, err := runner.Run("qm", "config", id)
	if err != nil {
		return fmt.Errorf("read VM %d: %w", vmid, err)
	}
	if !proxmoxHalfDoneInstall(vmid, parseProxmoxVMConfig(raw)) {
		return fmt.Errorf("VM %d has no installer media attached any more; it was left as it is", vmid)
	}
	if status, err := runner.Run("qm", "status", id); err != nil {
		return fmt.Errorf("read VM %d status: %w", vmid, err)
	} else if !strings.Contains(status, "stopped") {
		if output, err := runner.Run("qm", "stop", id); err != nil {
			return fmt.Errorf("stop VM %d: %w: %s", vmid, err, clip(output, 300))
		}
	}
	return detachProxmoxInstallMedia(vmid, runner)
}

// RunProxmoxApplianceSilent runs a Proxmox install without Bubble Tea: it starts the install unit and follows it
// on stdout (youeye.proxmox.progress.v1 lines). The install goes on when this run ends. With --config it is the
// unit's own run.
func RunProxmoxApplianceSilent(opts CLIOptions) error {
	if opts.ProxmoxUnitRequestPath != "" {
		return runProxmoxInstallUnit(opts.ProxmoxUnitRequestPath)
	}
	if !opts.Yes {
		return fmt.Errorf("--silent requires --yes")
	}
	runner := execProxmoxCommandRunner{}
	inventory, err := discoverProxmoxApplianceInventory(runner)
	if err != nil {
		return err
	}
	config := proxmoxApplianceConfigFromOptions(opts, inventory)
	if _, err := prepareProxmoxInstallerStart(inventory, config.CacheRoot, runner); err != nil {
		fmt.Fprintln(os.Stderr, "warning:", err)
	}
	if err := validateProxmoxApplianceConfig(config, inventory); err != nil {
		return err
	}
	if !config.EraseConfirmed {
		return fmt.Errorf("disk erasure was not confirmed (--erase-confirmed); no VM or disk was changed")
	}
	progressPath, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: config}, runner)
	if err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "The install runs in %s and goes on if this command ends; watch it with %s\n", proxmoxInstallUnit(config.VMID), proxmoxInstallWatchHint(config.VMID))
	return printProxmoxProgress(os.Stdout, followProxmoxInstall(context.Background(), config.VMID, progressPath, runner))
}

// printProxmoxProgress writes the followed updates as youeye.proxmox.progress.v1 lines and returns the install's
// error, if it ended with one.
func printProxmoxProgress(out io.Writer, updates <-chan proxmoxApplianceProgress) error {
	encoder := json.NewEncoder(out)
	for update := range updates {
		if err := encoder.Encode(proxmoxProgressRecordOf(update)); err != nil {
			return err
		}
		if update.Err != nil {
			return update.Err
		}
	}
	return nil
}
