package usage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const payloadPrefix = "lxc.payload."

// restartSuffix is what LXC adds when a container's old cgroup is still there as it starts again.
var restartSuffix = regexp.MustCompile(`-\d+$`)

// Kernel reads the box's own files (tests point it at a made-up tree).
type Kernel struct {
	// CgroupRoot is /sys/fs/cgroup, ProcRoot /proc, DRIRoot /dev/dri, SysDRMRoot /sys/class/drm.
	CgroupRoot, ProcRoot, DRIRoot, SysDRMRoot string
	Cores                                     int
	// Instances lists the containers Incus knows and whether each holds a GPU. Asked only when a cgroup's name is
	// not clear, and for the GPU.
	Instances func(ctx context.Context) (map[Key]Instance, error)
	Now       func() time.Time

	instances   map[Key]Instance
	instancesAt time.Time
}

// Instance is what the reading needs of Incus.
type Instance struct{ GPU bool }

// LiveKernel is the running box.
func LiveKernel(instances func(ctx context.Context) (map[Key]Instance, error)) *Kernel {
	return &Kernel{CgroupRoot: "/sys/fs/cgroup", ProcRoot: "/proc", DRIRoot: "/dev/dri", SysDRMRoot: "/sys/class/drm", Cores: runtime.NumCPU(),
		Instances: instances, Now: time.Now}
}

// counters is one container at one moment.
type counters struct {
	inode uint64
	cpu   *uint64 // microseconds since the container's start
	mem   *uint64
	swap  *uint64
}

// reading is the whole box at one moment; two of them make a sample.
type reading struct {
	at         time.Time
	cpuTotal   *uint64 // clock ticks of all cores
	cpuIdle    uint64
	box        Box
	containers map[Key]counters
	gpu        *gpuReading // nil without a render node
}

func (k *Kernel) read(ctx context.Context) (*reading, error) {
	r := &reading{at: k.Now(), containers: map[Key]counters{}}
	entries, err := os.ReadDir(k.CgroupRoot)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if name, ok := strings.CutPrefix(e.Name(), payloadPrefix); ok && e.IsDir() {
			names = append(names, name)
		}
	}
	for _, name := range names {
		key := k.keyOf(ctx, name)
		dir := filepath.Join(k.CgroupRoot, payloadPrefix+name)
		c, ok := readContainer(dir)
		if !ok {
			continue // It stopped between the listing and the read.
		}
		if _, twice := r.containers[key]; twice && !populated(dir) {
			continue // What a restart left behind; the running one is already there.
		}
		r.containers[key] = c
	}
	k.readBox(r)
	if cards := k.renderNodes(); cards != nil {
		r.gpu = k.readGPU(ctx, cards, names, r)
	}
	return r, nil
}

// keyOf turns a cgroup's name (<container>, <project>_<container> outside the default project) into the container. A
// name ending in -<number> may be LXC's own addition: Incus says which names exist.
func (k *Kernel) keyOf(ctx context.Context, name string) Key {
	key := splitProject(name)
	if !restartSuffix.MatchString(name) {
		return key
	}
	base := splitProject(restartSuffix.ReplaceAllString(name, ""))
	known := k.known(ctx, func(m map[Key]Instance) bool { _, a := m[key]; _, b := m[base]; return a || b })
	if _, real := known[key]; real {
		return key
	}
	if _, real := known[base]; real {
		return base
	}
	return key
}

// splitProject reads Incus's own naming: neither a project nor a container has an underscore in its name.
func splitProject(name string) Key {
	if project, rest, ok := strings.Cut(name, "_"); ok {
		return Key{Project: project, Name: rest}
	}
	return Key{Project: "default", Name: name}
}

const instancesMaxAge = 10 * time.Minute

// known is Incus's list, read again when it is old or doesn't satisfy (at most once a minute then).
func (k *Kernel) known(ctx context.Context, enough func(map[Key]Instance) bool) map[Key]Instance {
	age := k.Now().Sub(k.instancesAt)
	if k.instances != nil && age >= 0 && age < instancesMaxAge && (enough(k.instances) || age < time.Minute-time.Second) {
		return k.instances
	}
	if k.Instances == nil {
		return nil
	}
	list, err := k.Instances(ctx)
	k.instancesAt = k.Now()
	if err == nil {
		k.instances = list
	} else if k.instances == nil {
		k.instances = map[Key]Instance{}
	}
	return k.instances
}

func readContainer(dir string) (counters, bool) {
	info, err := os.Stat(dir)
	if err != nil {
		return counters{}, false
	}
	var c counters
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		c.inode = st.Ino
	}
	c.cpu = fieldOf(filepath.Join(dir, "cpu.stat"), "usage_usec")
	current, err := readUint(filepath.Join(dir, "memory.current"))
	if err == nil {
		// Without memory.stat the number would hold cache that isn't the container's need: then it is unknown.
		if inactive := fieldOf(filepath.Join(dir, "memory.stat"), "inactive_file"); inactive != nil {
			c.mem = ptr(current - min(current, *inactive))
		}
	}
	if swap, err := readUint(filepath.Join(dir, "memory.swap.current")); err == nil {
		c.swap = &swap
	}
	if c.cpu == nil && c.mem == nil {
		if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) {
			return counters{}, false
		}
	}
	return c, true
}

func populated(dir string) bool {
	v := fieldOf(filepath.Join(dir, "cgroup.events"), "populated")
	return v != nil && *v == 1
}

func readUint(path string) (uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(string(bytes.TrimSpace(data)), 10, 64)
}

// fieldOf reads "name value" lines (cpu.stat, memory.stat, cgroup.events); nil when there is none.
func fieldOf(path, field string) *uint64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	for len(data) > 0 {
		line := data
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			line, data = data[:i], data[i+1:]
		} else {
			data = nil
		}
		rest, ok := bytes.CutPrefix(line, []byte(field+" "))
		if !ok {
			continue
		}
		if v, err := strconv.ParseUint(string(bytes.TrimSpace(rest)), 10, 64); err == nil {
			return &v
		}
		return nil
	}
	return nil
}

func (k *Kernel) readBox(r *reading) {
	if data, err := os.ReadFile(filepath.Join(k.ProcRoot, "stat")); err == nil {
		r.cpuTotal, r.cpuIdle = parseStat(string(data))
	}
	mem := meminfo(filepath.Join(k.ProcRoot, "meminfo"))
	arc := arcSize(filepath.Join(k.ProcRoot, "spl/kstat/zfs/arcstats"))
	r.box.ZFSCacheBytes = arc
	if total, ok := mem["MemTotal"]; ok {
		r.box.MemoryTotalBytes = &total
		if available, ok := mem["MemAvailable"]; ok {
			used := total - min(total, available)
			if arc != nil {
				used -= min(used, *arc)
			}
			r.box.MemoryUsedBytes = &used
		}
	}
	if total, ok := mem["SwapTotal"]; ok {
		r.box.SwapTotalBytes = &total
		if free, ok := mem["SwapFree"]; ok {
			r.box.SwapUsedBytes = ptr(total - min(total, free))
		}
	}
}

// parseStat adds up the first line of /proc/stat; waiting for a disk counts as idle.
func parseStat(data string) (total *uint64, idle uint64) {
	line, _, _ := strings.Cut(data, "\n")
	fields := strings.Fields(line)
	if len(fields) < 6 || fields[0] != "cpu" {
		return nil, 0
	}
	var sum uint64
	for i, field := range fields[1:min(len(fields), 9)] { // guest time is already in user time
		v, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return nil, 0
		}
		sum += v
		if i == 3 || i == 4 {
			idle += v
		}
	}
	return &sum, idle
}

func meminfo(path string) map[string]uint64 {
	values := map[string]uint64{}
	data, err := os.ReadFile(path)
	if err != nil {
		return values
	}
	for _, line := range strings.Split(string(data), "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		if v, err := strconv.ParseUint(strings.TrimSuffix(strings.TrimSpace(rest), " kB"), 10, 64); err == nil {
			values[name] = v * 1024
		}
	}
	return values
}

func arcSize(path string) *uint64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "size" {
			if v, err := strconv.ParseUint(fields[2], 10, 64); err == nil {
				return &v
			}
		}
	}
	return nil
}

// between makes the live numbers of two readings. A container that started again in between counts from its start: its
// counters began at 0 then. before may be nil (the first reading): then nothing with a pace is known.
func between(before, after *reading, cores int) *Live {
	live := &Live{Cores: cores, Box: after.box, Containers: []Container{}}
	if before != nil && before.cpuTotal != nil && after.cpuTotal != nil && *after.cpuTotal > *before.cpuTotal {
		total := *after.cpuTotal - *before.cpuTotal
		idle := after.cpuIdle - min(after.cpuIdle, before.cpuIdle)
		live.Box.CPUPercent = percentPtr(float64(total-min(total, idle)) / float64(total) * 100)
	}
	var elapsed float64
	if before != nil {
		elapsed = float64(after.at.Sub(before.at).Microseconds())
	}
	gpu := gpuBetween(before, after, elapsed)
	for _, key := range sortedKeys(after.containers) {
		now := after.containers[key]
		c := Container{Project: key.Project, Name: key.Name, MemoryBytes: now.mem, SwapBytes: now.swap}
		if elapsed > 0 && now.cpu != nil {
			var from uint64
			known := true
			if was, ok := before.containers[key]; ok && was.inode == now.inode {
				if was.cpu == nil {
					known = false
				} else if *was.cpu <= *now.cpu {
					from = *was.cpu
				}
			}
			if known {
				c.CPUPercent = percentPtr(float64(*now.cpu-from) / (elapsed * float64(cores)) * 100)
			}
		}
		if gpu != nil {
			c.GPUPercent = gpu.containers[key]
		}
		live.Containers = append(live.Containers, c)
	}
	if gpu != nil {
		live.GPUs = gpu.cards
		live.Box.GPUPercent = gpu.box
	}
	return live
}

func marshalPercent(v *float64) ([]byte, error) { return json.Marshal(v) }
