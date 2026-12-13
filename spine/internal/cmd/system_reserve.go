package cmd

import (
	"context"
	"fmt"
	"log/slog"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// The system reserve: a ZFS reservation on YouEye's own datasets keeps room for PostgreSQL, the Control Panel's
// files (default/data), Incus's database (default/incus-state) and the roots of YouEye's own containers
// (default/incus/containers/youeye-*: Incus writes into a container's root each time it starts it, so on a full pool
// a core container that stopped, for a backup or a restart, could not start again) when apps fill the pool, so the
// box keeps running and can be put right on a full disk. It has no size limit for the apps: it only holds back a little beyond what the
// system uses now. A `reservation`, never a `refreservation` (which would make a snapshot of default/data, as a
// backup takes one, need the dataset's whole size free).
//
// Every minute, on an installed appliance's marked pool, each dataset's reservation follows its used space plus its
// headroom, raised and lowered as the dataset changes (a quarter of the headroom's slack either way). It is never
// set above what the pool can give (then it stays as it is, logged once), and a reservation Spine did not set (no
// youeye:reserve property) is left alone. `youeye storage care --json` lists it; nothing shows it as a size.
//
// YouEye's own staging on Data (a System update's downloads, a backup's copies, an image load) is checked against
// the space free outside the reserve (storage.OutsideReserve), so it can't use the reserve up. While staging grows,
// the reservation follows it; once the staging is deleted it comes down within a minute, so the apps get that space
// back at once rather than after a long tick. Each such check settles the reserve first (storage.SettleReserve): a
// reservation above what its dataset uses now plus its headroom comes down to exactly that, so staging deleted
// seconds before (the last app's backup copies, a database dump) is not still counted as taken. A tick is a few zfs
// reads; a write only when the reservation moves.

const (
	systemReserveTick = time.Minute
	// systemReserveProperty marks a reservation Spine set (its value is what Spine set).
	systemReserveProperty = "youeye:reserve"
)

// reserveTarget is a dataset and its headroom: min(cap, percent of the pool's size).
type reserveTarget struct {
	dataset string
	cap     int64
	percent int64
}

var systemReserveTargets = []reserveTarget{
	{dataset: storage.DataDataset, cap: 2 << 30, percent: 5},
	{dataset: storage.IncusStateDataset, cap: 512 << 20, percent: 1},
}

const (
	// coreRootsParent holds the containers' roots; YouEye's own are those named coreRootPrefix….
	coreRootsParent = storage.IncusDataset + "/containers"
	coreRootPrefix  = "youeye-"
	// incusDeletedParent is where Incus keeps a deleted dataset something still depends on: a reservation Spine
	// set on a core root that ended there is taken off again, so it holds no space for a container that is gone.
	incusDeletedParent = storage.IncusDataset + "/deleted"
)

// coreRootReserve is each core container root's headroom: starting a container writes a few kilobytes there.
var coreRootReserve = reserveTarget{cap: 64 << 20, percent: 1}

// reserveTargetsNow is the fixed targets and a target for each core container root there is now.
func reserveTargetsNow(roots []string) []reserveTarget {
	targets := append([]reserveTarget{}, systemReserveTargets...)
	for _, root := range roots {
		target := coreRootReserve
		target.dataset = root
		targets = append(targets, target)
	}
	return targets
}

// isCoreRoot: a dataset directly under default/incus/containers named youeye-….
func isCoreRoot(dataset string) bool {
	name, ok := strings.CutPrefix(dataset, coreRootsParent+"/")
	return ok && strings.HasPrefix(name, coreRootPrefix) && !strings.Contains(name, "/")
}

func (t reserveTarget) headroom(poolSize int64) int64 {
	share := poolSize * t.percent / 100
	if share < t.cap {
		return share
	}
	return t.cap
}

// reserveRead is a dataset's space as ZFS reports it, in bytes; marked is the youeye:reserve property's value ("" when
// it is not set).
type reserveRead struct {
	used, available, reservation int64
	marked                       string
}

// reserveState is a dataset's reserve as `youeye storage care --json` lists it.
type reserveState struct {
	Dataset     string `json:"dataset"`
	Used        int64  `json:"used"`
	Reservation int64  `json:"reservation"`
	// Target is what Spine keeps it at: used + headroom.
	Target int64 `json:"target"`
	// Managed: Spine set it (false: a reservation someone else set, left alone, or none yet).
	Managed bool   `json:"managed"`
	Note    string `json:"note,omitempty"`
}

// reserveAction is what a tick does with one dataset.
type reserveAction struct {
	set   bool
	value int64
	// note says why nothing is set (logged once while it holds).
	note string
}

func planReserve(read reserveRead, headroom int64) reserveAction {
	if read.reservation > 0 && read.marked == "" {
		return reserveAction{note: "a reservation YouEye did not set is left alone"}
	}
	target := read.used + headroom
	slack := headroom / 4
	if read.marked != "" && read.reservation >= target-slack && read.reservation <= target+slack {
		return reserveAction{}
	}
	// What the pool can give the dataset: its used space and what is available to it (its own unused reservation
	// included).
	if limit := read.used + read.available; target > limit {
		return reserveAction{note: fmt.Sprintf("the pool can't give the reserve (%s wanted, %s possible); it stays as it is",
			humanBytes(target), humanBytes(limit))}
	}
	return reserveAction{set: true, value: target}
}

type systemReserveDeps struct {
	poolSize func(ctx context.Context) (int64, error)
	read     func(ctx context.Context, dataset string) (reserveRead, error)
	set      func(ctx context.Context, dataset string, value int64) error
	// coreRoots lists the datasets under coreRootsParent (filtered with isCoreRoot).
	coreRoots func(ctx context.Context) ([]string, error)
	// leftovers lists the datasets under incusDeletedParent that carry Spine's mark.
	leftovers func(ctx context.Context) ([]string, error)
	// release takes Spine's reservation and mark off a dataset.
	release func(ctx context.Context, dataset string) error
	logf    func(level slog.Level, format string, args ...any)
}

// coreRootsNow is the core container roots there are now (none, noted, when they can't be listed).
func coreRootsNow(ctx context.Context, deps systemReserveDeps, note func(string)) []string {
	if deps.coreRoots == nil {
		return nil
	}
	all, err := deps.coreRoots(ctx)
	if err != nil {
		note("the container roots can't be listed: " + err.Error())
		return nil
	}
	note("")
	roots := []string{}
	for _, dataset := range all {
		if isCoreRoot(dataset) {
			roots = append(roots, dataset)
		}
	}
	return roots
}

type systemReserveJob struct {
	// mu keeps the minute's tick and a check's settle apart.
	mu   sync.Mutex
	deps systemReserveDeps
	// noted is what was logged last per dataset, so each condition is logged once.
	noted map[string]string
}

func (j *systemReserveJob) note(dataset, text string, level slog.Level) {
	if j.noted == nil {
		j.noted = map[string]string{}
	}
	if j.noted[dataset] == text {
		return
	}
	j.noted[dataset] = text
	if text != "" {
		j.deps.logf(level, "system reserve: %s: %s", dataset, text)
	}
}

func (j *systemReserveJob) tick(ctx context.Context) { j.run(ctx, false) }

// settle is a tick that also lowers a reservation of Spine's that is above its target by less than the slack, to the
// target exactly (storage.SettleReserve).
func (j *systemReserveJob) settle(ctx context.Context) { j.run(ctx, true) }

func (j *systemReserveJob) run(ctx context.Context, settle bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	size, err := j.deps.poolSize(ctx)
	if err != nil {
		j.note("pool", "the pool's size can't be read: "+err.Error(), slog.LevelWarn)
		return
	}
	j.note("pool", "", slog.LevelInfo)
	roots := coreRootsNow(ctx, j.deps, func(text string) { j.note(coreRootsParent, text, slog.LevelWarn) })
	j.forgetGoneRoots(roots)
	for _, target := range reserveTargetsNow(roots) {
		read, err := j.deps.read(ctx, target.dataset)
		if err != nil {
			if isCoreRoot(target.dataset) && strings.Contains(err.Error(), "does not exist") {
				// Incus deleted the container between the list and the read (a core update replaces them).
				delete(j.noted, target.dataset)
				continue
			}
			j.note(target.dataset, "can't be read: "+err.Error(), slog.LevelWarn)
			continue
		}
		action := planReserve(read, target.headroom(size))
		if target := read.used + target.headroom(size); settle && !action.set && read.marked != "" && read.reservation > target {
			action = reserveAction{set: true, value: target}
		}
		if !action.set {
			j.note(target.dataset, action.note, slog.LevelWarn)
			continue
		}
		if err := j.deps.set(ctx, target.dataset, action.value); err != nil {
			j.note(target.dataset, "not set: "+err.Error(), slog.LevelWarn)
			continue
		}
		if read.marked == "" {
			j.deps.logf(slog.LevelInfo, "system reserve: %s: kept at %s (its use and %s)", target.dataset,
				humanBytes(action.value), humanBytes(target.headroom(size)))
		}
		j.note(target.dataset, "", slog.LevelInfo)
	}
	j.releaseLeftovers(ctx)
}

// forgetGoneRoots drops what was noted for a core root that is gone, so a container made again under the same name
// has its conditions logged afresh.
func (j *systemReserveJob) forgetGoneRoots(roots []string) {
	for dataset := range j.noted {
		if isCoreRoot(dataset) && !slices.Contains(roots, dataset) {
			delete(j.noted, dataset)
		}
	}
}

// releaseLeftovers takes Spine's reservation off a core root Incus kept as deleted.
func (j *systemReserveJob) releaseLeftovers(ctx context.Context) {
	if j.deps.leftovers == nil {
		return
	}
	leftovers, err := j.deps.leftovers(ctx)
	if err != nil {
		j.note(incusDeletedParent, "can't be read: "+err.Error(), slog.LevelWarn)
		return
	}
	j.note(incusDeletedParent, "", slog.LevelInfo)
	for _, dataset := range leftovers {
		if err := j.deps.release(ctx, dataset); err != nil {
			j.note(dataset, "not released: "+err.Error(), slog.LevelWarn)
			continue
		}
		j.deps.logf(slog.LevelInfo, "system reserve: %s: released (Incus deleted it)", dataset)
		delete(j.noted, dataset)
	}
}

// systemReserveStates is each dataset's reserve now, for `youeye storage care --json`.
func systemReserveStates(ctx context.Context, deps systemReserveDeps) []reserveState {
	size, err := deps.poolSize(ctx)
	states := []reserveState{}
	rootsNote := ""
	roots := coreRootsNow(ctx, deps, func(text string) { rootsNote = text })
	if rootsNote != "" {
		states = append(states, reserveState{Dataset: coreRootsParent + "/" + coreRootPrefix + "*", Note: rootsNote})
	}
	for _, target := range reserveTargetsNow(roots) {
		state := reserveState{Dataset: target.dataset}
		read, readErr := deps.read(ctx, target.dataset)
		switch {
		case readErr != nil:
			state.Note = readErr.Error()
		case err != nil:
			state.Note = err.Error()
		default:
			state.Used, state.Reservation, state.Managed = read.used, read.reservation, read.marked != ""
			state.Target = read.used + target.headroom(size)
			state.Note = planReserve(read, target.headroom(size)).note
		}
		states = append(states, state)
	}
	return states
}

func startSystemReserve() {
	job := &systemReserveJob{deps: liveSystemReserveDeps()}
	storage.SetReserveSettler(func(ctx context.Context) {
		if liveDiskCareGuards().installed == nil {
			job.settle(ctx)
		}
	})
	go func() {
		for {
			func() {
				defer func() {
					if r := recover(); r != nil {
						job.deps.logf(slog.LevelError, "system reserve: %v", r)
					}
				}()
				if liveDiskCareGuards().installed != nil {
					return
				}
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
				defer cancel()
				job.tick(ctx)
			}()
			time.Sleep(systemReserveTick)
		}
	}()
}

func zfsGetBytes(ctx context.Context, dataset string, properties ...string) (map[string]string, error) {
	out, err := exec.CommandContext(ctx, "zfs", "get", "-Hp", "-o", "property,value", strings.Join(properties, ","), dataset).CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("zfs get %s: %v (%s)", dataset, err, strings.TrimSpace(string(out)))
	}
	values := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if property, value, ok := strings.Cut(line, "\t"); ok {
			values[property] = value
		}
	}
	return values, nil
}

func parseZFSBytes(value string) int64 {
	if value == "none" || value == "-" {
		return 0
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0
	}
	return parsed
}

func liveSystemReserveDeps() systemReserveDeps {
	return systemReserveDeps{
		poolSize: func(ctx context.Context) (int64, error) {
			// What the pool's datasets can hold: the root dataset's used and available space.
			values, err := zfsGetBytes(ctx, diskCarePool, "used", "available")
			if err != nil {
				return 0, err
			}
			size := parseZFSBytes(values["used"]) + parseZFSBytes(values["available"])
			if size <= 0 {
				return 0, fmt.Errorf("pool %s reports no space", diskCarePool)
			}
			return size, nil
		},
		read: func(ctx context.Context, dataset string) (reserveRead, error) {
			values, err := zfsGetBytes(ctx, dataset, "used", "available", "reservation", systemReserveProperty)
			if err != nil {
				return reserveRead{}, err
			}
			marked := values[systemReserveProperty]
			if marked == "-" {
				marked = ""
			}
			return reserveRead{used: parseZFSBytes(values["used"]), available: parseZFSBytes(values["available"]),
				reservation: parseZFSBytes(values["reservation"]), marked: marked}, nil
		},
		coreRoots: func(ctx context.Context) ([]string, error) {
			out, err := exec.CommandContext(ctx, "zfs", "list", "-H", "-o", "name", "-d", "1", "-t", "filesystem", coreRootsParent).CombinedOutput()
			if err != nil {
				return nil, fmt.Errorf("zfs list %s: %v (%s)", coreRootsParent, err, strings.TrimSpace(string(out)))
			}
			return strings.Fields(string(out)), nil
		},
		leftovers: func(ctx context.Context) ([]string, error) {
			out, err := exec.CommandContext(ctx, "zfs", "get", "-H", "-r", "-t", "filesystem", "-o", "name,source", systemReserveProperty, incusDeletedParent).CombinedOutput()
			if err != nil {
				if strings.Contains(string(out), "does not exist") {
					return nil, nil
				}
				return nil, fmt.Errorf("zfs get %s: %v (%s)", incusDeletedParent, err, strings.TrimSpace(string(out)))
			}
			return markedLeftovers(string(out)), nil
		},
		release: func(ctx context.Context, dataset string) error {
			if out, err := exec.CommandContext(ctx, "zfs", "set", "reservation=none", dataset).CombinedOutput(); err != nil {
				return fmt.Errorf("zfs set reservation=none: %v (%s)", err, strings.TrimSpace(string(out)))
			}
			if out, err := exec.CommandContext(ctx, "zfs", "inherit", systemReserveProperty, dataset).CombinedOutput(); err != nil {
				return fmt.Errorf("zfs inherit %s: %v (%s)", systemReserveProperty, err, strings.TrimSpace(string(out)))
			}
			return nil
		},
		set: func(ctx context.Context, dataset string, value int64) error {
			text := strconv.FormatInt(value, 10)
			out, err := exec.CommandContext(ctx, "zfs", "set", "reservation="+text, systemReserveProperty+"="+text, dataset).CombinedOutput()
			if err != nil {
				return fmt.Errorf("zfs set reservation: %v (%s)", err, strings.TrimSpace(string(out)))
			}
			return nil
		},
		logf: func(level slog.Level, format string, args ...any) {
			logging.LineAt(level, "disk-care", "", format, args...)
		},
	}
}

// markedLeftovers reads `zfs get -H -o name,source youeye:reserve`: the datasets the mark is set on (source local).
func markedLeftovers(out string) []string {
	marked := []string{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if name, source, ok := strings.Cut(line, "\t"); ok && source == "local" {
			marked = append(marked, name)
		}
	}
	return marked
}
