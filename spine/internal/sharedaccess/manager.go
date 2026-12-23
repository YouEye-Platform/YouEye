package sharedaccess

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
)

// The states of a pass.
const (
	StateRunning = "running"
	StateDone    = "done"
	StateFailed  = "failed"
	// StateWaiting: the folder is not mounted on the box now (no app that uses it runs); the pass starts when asked
	// again once one does.
	StateWaiting = "waiting"
	// StateNone: no pass was ever asked for this folder.
	StateNone = "none"
)

// Status is a shared folder's household access pass, as the routes answer it and as it is kept on disk.
type Status struct {
	Pool   string `json:"pool"`
	Volume string `json:"volume"`
	// Remove: the pass takes household access off (youeye shared-folders access --remove).
	Remove bool   `json:"remove"`
	State  string `json:"state"`
	// Files is what the pass has looked at (folders and files), Changed what it changed, Errors what it could not.
	Files   int64  `json:"files"`
	Changed int64  `json:"changed"`
	Errors  int64  `json:"errors"`
	Error   string `json:"error,omitempty"`
	// VolumeCreated is when Incus made the folder's volume (its created_at): a folder deleted and made again under the
	// same name has another, so its old pass does not count for it.
	VolumeCreated string `json:"volume_created_at,omitempty"`
	Started       string `json:"started_at,omitempty"`
	Ended         string `json:"ended_at,omitempty"`
}

// RequestError is a refused request (a bad pool or folder name, not a YouEye shared folder).
type RequestError struct{ Message string }

func (e *RequestError) Error() string { return e.Message }

var (
	poolName   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`)
	sharedName = regexp.MustCompile(`^ye-shared-[a-z0-9][a-z0-9-]{0,52}$`)
)

// Host is what the manager reads on the box (fakes in tests).
type Host struct {
	// StateDir keeps each folder's status, so that a Spine restart resumes a pass.
	StateDir string
	// PoolsRoot is where Incus mounts its storage pools' volumes.
	PoolsRoot string
	// Query answers an Incus API GET with its metadata (`incus query`).
	Query func(ctx context.Context, path string) ([]byte, error)
	// MountInfo is the host's /proc/self/mountinfo.
	MountInfo func() ([]byte, error)
	// MountVolume mounts a volume Incus has not mounted at a private folder for one call (the places route), with the
	// function that lets it go; nil: such a volume is refused.
	MountVolume func(driver string, poolConfig map[string]string, volume string) (string, func(), error)
}

// DefaultHost is the real box.
func DefaultHost() Host {
	return Host{
		StateDir:  "/var/lib/youeye/shared-access",
		PoolsRoot: "/var/lib/incus/storage-pools",
		Query: func(ctx context.Context, path string) ([]byte, error) {
			out, err := exec.CommandContext(ctx, "incus", "query", path).CombinedOutput()
			if err != nil {
				return nil, fmt.Errorf("incus query %s: %v: %s", path, err, strings.TrimSpace(string(out)))
			}
			return out, nil
		},
		MountInfo:   func() ([]byte, error) { return os.ReadFile("/proc/self/mountinfo") },
		MountVolume: mountPrivately,
	}
}

type job struct {
	status Status
	counts *counts
	cancel context.CancelCauseFunc
	done   chan struct{}
}

// errNoAppRuns stops a pass when no app that uses the folder runs any more: Incus unmounts the folder then, and a
// pass that held it open would keep the unmount from finishing. It is "waiting" until an app runs again.
var errNoAppRuns = errors.New("no app that uses the folder runs now")

// folderMount is a shared folder as the pass needs it.
type folderMount struct {
	// root is where it is mounted on the box ("": not mounted now).
	root    string
	created string
	// watched: Incus mounts it only while an app uses it (any driver but dir), so the pass stops when none runs.
	watched bool
}

// Manager runs the passes: one at a time across the box (the others wait their turn, shown as running), at most one
// per folder.
type Manager struct {
	host Host
	// walk is the pass itself (walk; a test may replace it).
	walk func(ctx context.Context, root string, remove bool, c *counts) error
	mu   sync.Mutex
	jobs map[string]*job
	turn chan struct{}
	now  func() time.Time
	// watchEvery is how often a running pass looks whether an app still uses its folder.
	watchEvery time.Duration
}

func NewManager(host Host) *Manager {
	return &Manager{host: host, walk: walk, jobs: map[string]*job{}, turn: make(chan struct{}, 1), now: time.Now,
		watchEvery: 3 * time.Second}
}

func key(pool, volume string) string { return pool + "/" + volume }

func validate(pool, volume string) error {
	if !poolName.MatchString(pool) || strings.Contains(pool, "..") {
		return &RequestError{Message: "invalid storage pool name"}
	}
	if !sharedName.MatchString(volume) {
		return &RequestError{Message: "not a shared folder name (ye-shared-<name>)"}
	}
	return nil
}

func (m *Manager) statePath(pool, volume string) string {
	return filepath.Join(m.host.StateDir, pool+"_"+volume+".json")
}

func (m *Manager) save(status Status) {
	if err := os.MkdirAll(m.host.StateDir, 0o700); err != nil {
		logging.Linef("shared-access", "", "status of %s not kept: %v", status.Volume, err)
		return
	}
	data, _ := json.MarshalIndent(status, "", "  ")
	path := m.statePath(status.Pool, status.Volume)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err == nil {
		err = os.Rename(tmp, path)
		if err == nil {
			return
		}
	}
	logging.Linef("shared-access", "", "status of %s not kept", status.Volume)
}

func (m *Manager) load(pool, volume string) (Status, bool) {
	data, err := os.ReadFile(m.statePath(pool, volume))
	if err != nil {
		return Status{}, false
	}
	var status Status
	if json.Unmarshal(data, &status) != nil || status.Pool != pool || status.Volume != volume {
		return Status{}, false
	}
	return status, true
}

// Status is a folder's pass as it stands: the running one's live counts, else what was kept.
func (m *Manager) Status(pool, volume string) (Status, error) {
	if err := validate(pool, volume); err != nil {
		return Status{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if current, ok := m.jobs[key(pool, volume)]; ok {
		return current.snapshot(), nil
	}
	if status, ok := m.load(pool, volume); ok {
		// A pass kept as running by a Spine that stopped shows as running until Resume starts it again.
		return status, nil
	}
	return Status{Pool: pool, Volume: volume, State: StateNone}, nil
}

func (j *job) snapshot() Status {
	status := j.status
	status.Files = j.counts.seen.Load()
	status.Changed = j.counts.changed.Load()
	status.Errors = j.counts.errors.Load()
	return status
}

// Start starts the pass on a shared folder (remove: the pass that takes household access off). A pass of the same
// kind already running goes on; one of the other kind is stopped first. A folder not mounted now is "waiting".
func (m *Manager) Start(ctx context.Context, pool, volume string, remove bool) (Status, error) {
	if err := validate(pool, volume); err != nil {
		return Status{}, err
	}
	mount, err := m.mountedRoot(ctx, pool, volume)
	if err != nil {
		var refused *RequestError
		if errors.As(err, &refused) {
			return Status{}, err
		}
		status := Status{Pool: pool, Volume: volume, Remove: remove, State: StateFailed, Error: err.Error(), Ended: m.stamp()}
		m.mu.Lock()
		defer m.mu.Unlock()
		if current, ok := m.jobs[key(pool, volume)]; ok {
			return current.snapshot(), nil
		}
		m.save(status)
		return status, nil
	}
	m.mu.Lock()
	// Until no pass runs on the folder, or one of this kind does (another Start may have made one while this one
	// waited for the other kind to stop).
	for {
		current, ok := m.jobs[key(pool, volume)]
		if !ok {
			break
		}
		if current.status.Remove == remove {
			defer m.mu.Unlock()
			return current.snapshot(), nil
		}
		current.cancel(nil)
		m.mu.Unlock()
		<-current.done
		m.mu.Lock()
	}
	defer m.mu.Unlock()
	if mount.root == "" {
		status := Status{Pool: pool, Volume: volume, Remove: remove, State: StateWaiting, Ended: m.stamp(), VolumeCreated: mount.created}
		m.save(status)
		return status, nil
	}
	runCtx, cancel := context.WithCancelCause(context.Background())
	j := &job{
		status: Status{Pool: pool, Volume: volume, Remove: remove, State: StateRunning, Started: m.stamp(), VolumeCreated: mount.created},
		counts: &counts{}, cancel: cancel, done: make(chan struct{}),
	}
	m.jobs[key(pool, volume)] = j
	m.save(j.status)
	go m.run(runCtx, j, mount)
	return j.snapshot(), nil
}

// Forget stops a folder's running pass and drops what was kept of its passes (a shared folder restore puts another
// volume in its place), so that its status is "none" until the Control Panel asks again.
func (m *Manager) Forget(pool, volume string) {
	if validate(pool, volume) != nil {
		return
	}
	m.mu.Lock()
	current, ok := m.jobs[key(pool, volume)]
	m.mu.Unlock()
	if ok {
		current.cancel(nil)
		<-current.done
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.jobs[key(pool, volume)]; !ok {
		_ = os.Remove(m.statePath(pool, volume))
	}
}

func (m *Manager) run(ctx context.Context, j *job, mount folderMount) {
	defer close(j.done)
	what := "giving household access to"
	if j.status.Remove {
		what = "taking household access off"
	}
	select {
	case m.turn <- struct{}{}:
	case <-ctx.Done():
		m.finish(j, ctx.Err())
		return
	}
	// The folder may have been unmounted while the pass waited its turn: its mount point would be an empty folder.
	if mount.watched {
		check, cancel := context.WithTimeout(ctx, 30*time.Second)
		now, err := m.mountedRoot(check, j.status.Pool, j.status.Volume)
		cancel()
		if err == nil && (now.root == "" || now.created != mount.created) {
			err = errNoAppRuns
		}
		if ctx.Err() != nil {
			// Stopped while it looked (the other kind of pass, a restore, Spine stopping), not an Incus failure.
			err = ctx.Err()
		}
		if err != nil {
			<-m.turn
			m.finish(j, err)
			return
		}
	}
	logging.Linef("shared-access", "", "%s %s in pool %s", what, j.status.Volume, j.status.Pool)
	result := make(chan error, 1)
	// On a goroutine of its own: the walk lowers its thread's priority and never gives the thread back.
	go func() { result <- m.walk(ctx, mount.root, j.status.Remove, j.counts) }()
	if mount.watched {
		go m.watch(ctx, j)
	}
	err := <-result
	// Stopped by the watch only if the walk did not finish anyway.
	if cause := context.Cause(ctx); err != nil && errors.Is(cause, errNoAppRuns) {
		err = cause
	}
	// The watch ends with the pass.
	j.cancel(nil)
	<-m.turn
	m.finish(j, err)
}

func (m *Manager) finish(j *job, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	status := j.snapshot()
	status.Ended = m.stamp()
	switch {
	case errors.Is(err, errNoAppRuns):
		// Asked again when an app runs (the Control Panel's hourly pass, an install, its start).
		status.State = StateWaiting
	case errors.Is(err, context.Canceled):
		// Stopped on purpose (the other kind of pass, a restore, Spine stopping): the Control Panel asks again.
		status.State = StateFailed
		status.Error = "stopped before it finished"
	case err != nil:
		status.State = StateFailed
		status.Error = err.Error()
	case status.Errors > 0:
		status.State = StateFailed
		status.Error = fmt.Sprintf("%d could not be changed; the first: %s", status.Errors, j.counts.firstError())
	default:
		status.State = StateDone
	}
	logging.Linef("shared-access", "", "%s in pool %s: %s, %d looked at, %d changed%s", status.Volume, status.Pool,
		status.State, status.Files, status.Changed, map[bool]string{true: ": " + status.Error, false: ""}[status.Error != ""])
	m.save(status)
	if m.jobs[key(status.Pool, status.Volume)] == j {
		delete(m.jobs, key(status.Pool, status.Volume))
	}
}

// Resume starts again every pass a stopped Spine left running (a pass can start over at any time).
func (m *Manager) Resume(ctx context.Context) {
	entries, err := os.ReadDir(m.host.StateDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(m.host.StateDir, entry.Name()))
		if err != nil {
			continue
		}
		var status Status
		if json.Unmarshal(data, &status) != nil || status.State != StateRunning || validate(status.Pool, status.Volume) != nil {
			continue
		}
		if _, err := m.Start(ctx, status.Pool, status.Volume, status.Remove); err != nil {
			logging.Linef("shared-access", "", "pass on %s not resumed: %v", status.Volume, err)
		}
	}
}

func (m *Manager) stamp() string { return m.now().UTC().Format(time.RFC3339) }

// watch stops the pass once no app that uses the folder runs (ctx ends with the pass).
func (m *Manager) watch(ctx context.Context, j *job) {
	ticker := time.NewTicker(m.watchEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		check, cancel := context.WithTimeout(ctx, 30*time.Second)
		used, err := m.inUse(check, j.status.Pool, j.status.Volume)
		cancel()
		// Unsure (Incus slow, an error): the pass goes on.
		if err == nil && !used {
			j.cancel(errNoAppRuns)
			return
		}
	}
}

// inUse says whether an instance that uses the folder is not stopped (Incus keeps it mounted for it).
func (m *Manager) inUse(ctx context.Context, pool, volume string) (bool, error) {
	raw, err := m.host.Query(ctx, "/1.0/storage-pools/"+pool+"/volumes/custom/"+volume)
	if err != nil {
		return false, err
	}
	var info struct {
		UsedBy []string `json:"used_by"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return false, err
	}
	for _, user := range info.UsedBy {
		name, ok := strings.CutPrefix(strings.SplitN(user, "?", 2)[0], "/1.0/instances/")
		if !ok || name == "" || strings.Contains(name, "/") {
			continue
		}
		raw, err := m.host.Query(ctx, "/1.0/instances/"+name+"/state")
		if err != nil {
			return false, err
		}
		var state struct {
			Status string `json:"status"`
		}
		if err := json.Unmarshal(raw, &state); err != nil {
			return false, err
		}
		if state.Status != "Stopped" {
			return true, nil
		}
	}
	return false, nil
}

// mountedRoot is where the folder is mounted on the box (root "" when it is not mounted now). The folder must be a
// YouEye shared folder of the pool; its path is always worked out here, never taken from the caller.
func (m *Manager) mountedRoot(ctx context.Context, pool, volume string) (folderMount, error) {
	raw, err := m.host.Query(ctx, "/1.0/storage-pools/"+pool+"/volumes/custom/"+volume)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "not found") {
			return folderMount{}, &RequestError{Message: fmt.Sprintf("shared folder %s was not found in pool %s", volume, pool)}
		}
		return folderMount{}, fmt.Errorf("the shared folder could not be read: %w", err)
	}
	var info struct {
		Name      string            `json:"name"`
		Config    map[string]string `json:"config"`
		CreatedAt string            `json:"created_at"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return folderMount{}, fmt.Errorf("the shared folder could not be read: %w", err)
	}
	if info.Config["user.youeye.kind"] != "shared" || "ye-shared-"+info.Config["user.youeye.storage_group"] != volume {
		return folderMount{}, &RequestError{Message: volume + " is not a YouEye shared folder"}
	}
	raw, err = m.host.Query(ctx, "/1.0/storage-pools/"+pool)
	if err != nil {
		return folderMount{}, fmt.Errorf("the storage pool %s could not be read: %w", pool, err)
	}
	var poolInfo struct {
		Driver string `json:"driver"`
	}
	if err := json.Unmarshal(raw, &poolInfo); err != nil {
		return folderMount{}, fmt.Errorf("the storage pool %s could not be read: %w", pool, err)
	}
	path := filepath.Join(m.host.PoolsRoot, pool, "custom", "default_"+volume)
	if poolInfo.Driver == "dir" {
		// A dir pool's volume is a plain folder, always there.
		if stat, err := os.Lstat(path); err != nil || !stat.IsDir() {
			return folderMount{}, fmt.Errorf("the shared folder's directory %s is missing", path)
		}
		return folderMount{root: path, created: info.CreatedAt}, nil
	}
	mounts, err := m.host.MountInfo()
	if err != nil {
		return folderMount{}, fmt.Errorf("the mounts could not be read: %w", err)
	}
	for _, line := range strings.Split(string(mounts), "\n") {
		if point, ok := mountPoint(line); ok && point == path {
			return folderMount{root: path, created: info.CreatedAt, watched: true}, nil
		}
	}
	return folderMount{created: info.CreatedAt, watched: true}, nil
}

// mountPoint is the mount point field of a /proc/self/mountinfo line, unescaped.
func mountPoint(line string) (string, bool) {
	fields := strings.Fields(line)
	if len(fields) < 10 {
		return "", false
	}
	field := fields[4]
	if !strings.Contains(field, `\`) {
		return field, true
	}
	var out strings.Builder
	for i := 0; i < len(field); i++ {
		if field[i] == '\\' && i+3 < len(field) {
			if value, err := strconv.ParseUint(field[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(value))
				i += 3
				continue
			}
		}
		out.WriteByte(field[i])
	}
	return out.String(), true
}
