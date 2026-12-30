package usage

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// box is a made-up machine: cgroups, /proc, /dev/dri.
type box struct {
	t         *testing.T
	root      string
	now       time.Time
	kernel    *Kernel
	instances map[Key]Instance
	asked     int
	ticks     uint64
	idle      uint64
}

func newBox(t *testing.T) *box {
	b := &box{t: t, root: t.TempDir(), now: time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC), instances: map[Key]Instance{}}
	b.kernel = &Kernel{CgroupRoot: filepath.Join(b.root, "cgroup"), ProcRoot: filepath.Join(b.root, "proc"), DRIRoot: filepath.Join(b.root, "dri"),
		SysDRMRoot: filepath.Join(b.root, "drm"), Cores: 4, Now: func() time.Time { return b.now },
		Instances: func(context.Context) (map[Key]Instance, error) {
			b.asked++
			return b.instances, nil
		}}
	b.write("proc/meminfo", "MemTotal:        8000 kB\nMemFree:  100 kB\nMemAvailable:    3000 kB\nSwapTotal: 1000 kB\nSwapFree: 400 kB\n")
	b.write("proc/spl/kstat/zfs/arcstats", "19 1 0x01 148 40256 1 2\nname type data\nsize                            4    1024000\nc_max 4 9\n")
	b.stat()
	_ = os.MkdirAll(b.kernel.CgroupRoot, 0o755)
	return b
}

func (b *box) write(path, text string) {
	b.t.Helper()
	path = filepath.Join(b.root, path)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		b.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		b.t.Fatal(err)
	}
}

func (b *box) remove(path string) {
	b.t.Helper()
	if err := os.RemoveAll(filepath.Join(b.root, path)); err != nil {
		b.t.Fatal(err)
	}
}

func (b *box) stat() {
	b.write("proc/stat", fmt.Sprintf("cpu  %d 0 0 %d 0 0 0 0 0 0\ncpu0 1 2 3\n", b.ticks, b.idle))
}

// container writes a container's counters: cpu in microseconds, memory in bytes.
func (b *box) container(name string, cpu, current, inactive, swap uint64) {
	dir := "cgroup/lxc.payload." + name + "/"
	b.write(dir+"cpu.stat", fmt.Sprintf("usage_usec %d\nuser_usec 1\n", cpu))
	b.write(dir+"memory.current", fmt.Sprintln(current))
	b.write(dir+"memory.stat", fmt.Sprintf("anon 5\ninactive_file %d\nactive_file 7\n", inactive))
	b.write(dir+"memory.swap.current", fmt.Sprintln(swap))
}

func (b *box) read() *reading {
	b.t.Helper()
	r, err := b.kernel.read(context.Background())
	if err != nil {
		b.t.Fatal(err)
	}
	return r
}

func find(t *testing.T, live *Live, project, name string) Container {
	t.Helper()
	for _, c := range live.Containers {
		if c.Project == project && c.Name == name {
			return c
		}
	}
	t.Fatalf("no %s/%s in %+v", project, name, live.Containers)
	return Container{}
}

func num[T uint64 | float64](v *T) string {
	if v == nil {
		return "null"
	}
	return fmt.Sprint(*v)
}

func want[T uint64 | float64](t *testing.T, what string, got *T, expected string) {
	t.Helper()
	if num(got) != expected {
		t.Errorf("%s: got %s, want %s", what, num(got), expected)
	}
}

func TestLiveNumbers(t *testing.T) {
	b := newBox(t)
	b.container("app-notes", 1_000_000, 5000, 1000, 10)
	b.container("lab_app-notes", 0, 900, 0, 0) // the same name in another project
	b.write("cgroup/lxc.monitor.app-notes/cpu.stat", "usage_usec 9\n")
	before := b.read()
	b.now = b.now.Add(10 * time.Second)
	b.container("app-notes", 11_000_000, 6000, 1000, 20) // one core of four, all the time
	b.container("lab_app-notes", 4_000_000, 900, 1000, 0)
	b.ticks, b.idle = 1500, 2500
	b.stat()
	live := between(before, b.read(), 4)
	if len(live.Containers) != 2 || live.Cores != 4 {
		t.Fatalf("%+v", live)
	}
	notes, lab := find(t, live, "default", "app-notes"), find(t, live, "lab", "app-notes")
	want(t, "cpu", notes.CPUPercent, "25")
	want(t, "memory", notes.MemoryBytes, "5000")
	want(t, "swap", notes.SwapBytes, "20")
	want(t, "cpu of the other project", lab.CPUPercent, "10")
	want(t, "more cache than memory", lab.MemoryBytes, "0")
	want(t, "box cpu", live.Box.CPUPercent, "37.5")
	want(t, "box memory without the ZFS cache", live.Box.MemoryUsedBytes, strconv.Itoa(5000*1024-1024000))
	want(t, "ZFS cache", live.Box.ZFSCacheBytes, "1024000")
	want(t, "box swap", live.Box.SwapUsedBytes, strconv.Itoa(600*1024))
	if live.GPUs != nil || notes.GPUPercent.Present || live.Box.GPUPercent != nil {
		t.Error("a box without a render node has a GPU part")
	}
	if b.asked != 0 {
		t.Errorf("Incus was asked %d times for clear names", b.asked)
	}
}

func TestRestartedContainerCountsFromItsStart(t *testing.T) {
	b := newBox(t)
	b.container("app-a", 50_000_000, 1, 0, 0)
	b.container("app-b", 1_000_000, 1, 0, 0)
	before := b.read()
	b.now = b.now.Add(10 * time.Second)
	b.remove("cgroup/lxc.payload.app-a")
	b.remove("cgroup/lxc.payload.app-b")
	b.write("cgroup/x", "") // so the new folders are new inodes
	b.container("app-a", 2_000_000, 1, 0, 0)
	b.container("app-b", 4_000_000, 1, 0, 0) // already past its old value
	b.container("app-new", 1_000_000, 1, 0, 0)
	live := between(before, b.read(), 4)
	want(t, "a", find(t, live, "default", "app-a").CPUPercent, "5")
	want(t, "new", find(t, live, "default", "app-new").CPUPercent, "2.5")
	if got := find(t, live, "default", "app-b").CPUPercent; got == nil || (*got != 10 && *got != 7.5) {
		t.Errorf("b: %s", num(got))
	}
}

func TestWhatCannotBeReadIsNull(t *testing.T) {
	b := newBox(t)
	b.container("app-a", 1, 1000, 100, 1)
	b.container("app-b", 1, 1000, 100, 1)
	b.container("app-c", 1, 1000, 100, 1)
	b.remove("cgroup/lxc.payload.app-b/cpu.stat")
	before := b.read()
	b.now = b.now.Add(time.Second)
	b.container("app-b", 100_000_000, 1000, 100, 1) // readable again: what it used meanwhile is unknown
	b.remove("cgroup/lxc.payload.app-a/cpu.stat")
	b.remove("cgroup/lxc.payload.app-a/memory.swap.current")
	b.write("cgroup/lxc.payload.app-a/memory.stat", "anon 5\n")
	b.remove("cgroup/lxc.payload.app-c") // stopped
	b.remove("proc/stat")
	b.write("proc/meminfo", "MemTotal: 10 kB\n")
	live := between(before, b.read(), 4)
	a := find(t, live, "default", "app-a")
	want(t, "cpu", a.CPUPercent, "null")
	want(t, "memory", a.MemoryBytes, "null")
	want(t, "swap", a.SwapBytes, "null")
	want(t, "cpu after a gap", find(t, live, "default", "app-b").CPUPercent, "null")
	want(t, "box cpu", live.Box.CPUPercent, "null")
	want(t, "box memory", live.Box.MemoryUsedBytes, "null")
	want(t, "box swap", live.Box.SwapTotalBytes, "null")
	if len(live.Containers) != 2 {
		t.Errorf("a stopped container is still there: %+v", live.Containers)
	}
	first := between(nil, b.read(), 4)
	want(t, "the first reading", find(t, first, "default", "app-b").CPUPercent, "null")
}

// LXC names a restarted container's cgroup <name>-1 while the old one is still there; a container may also be called so.
func TestCgroupNamesAfterARestart(t *testing.T) {
	b := newBox(t)
	b.instances = map[Key]Instance{{"default", "app-a"}: {}, {"default", "web-2"}: {}, {"lab", "x"}: {}}
	b.container("app-a", 5, 1000, 0, 0)
	b.write("cgroup/lxc.payload.app-a/cgroup.events", "populated 0\nfrozen 0\n")
	b.container("app-a-1", 7, 2000, 0, 0)
	b.write("cgroup/lxc.payload.app-a-1/cgroup.events", "populated 1\nfrozen 0\n")
	b.container("web-2", 1, 3000, 0, 0)
	b.container("lab_x-1", 1, 4000, 0, 0)
	live := between(nil, b.read(), 4)
	if len(live.Containers) != 3 {
		t.Fatalf("%+v", live.Containers)
	}
	want(t, "the running one", find(t, live, "default", "app-a").MemoryBytes, "2000")
	find(t, live, "default", "web-2")
	find(t, live, "lab", "x")
	b.read()
	if b.asked != 1 {
		t.Errorf("Incus was asked %d times", b.asked)
	}
	b.kernel.Instances = func(context.Context) (map[Key]Instance, error) { return nil, errors.New("not now") }
	b.now = b.now.Add(time.Hour)
	find(t, between(nil, b.read(), 4), "default", "app-a") // what was known stays
}

func (b *box) card(node, address, driver string) {
	b.write("dri/"+node, "")
	b.write("pci/"+address+"/x", "")
	b.write("drivers/"+driver+"/x", "")
	_ = os.MkdirAll(filepath.Join(b.root, "drm", node), 0o755)
	_ = os.Symlink(filepath.Join(b.root, "pci", address), filepath.Join(b.root, "drm", node, "device"))
	_ = os.Symlink(filepath.Join(b.root, "drivers", driver), filepath.Join(b.root, "pci", address, "driver"))
}

// process puts a pid with one open GPU file in a container's cgroup (its init's or a service's own).
func (b *box) process(cgroup, pid string, infos ...string) {
	path := "cgroup/lxc.payload." + cgroup + "/cgroup.procs"
	old, _ := os.ReadFile(filepath.Join(b.root, path))
	if !strings.Contains("\n"+string(old), "\n"+pid+"\n") {
		b.write(path, string(old)+pid+"\n")
	}
	for i, info := range infos {
		fd := strconv.Itoa(i + 3)
		b.write("proc/"+pid+"/fdinfo/"+fd, info)
		_ = os.MkdirAll(filepath.Join(b.root, "proc", pid, "fd"), 0o755)
		_ = os.Remove(filepath.Join(b.root, "proc", pid, "fd", fd))
		_ = os.Symlink("/dev/dri/renderD128", filepath.Join(b.root, "proc", pid, "fd", fd))
	}
}

const i915Info = "pos:\t0\nflags:\t02100002\ndrm-driver:\ti915\ndrm-client-id:\t%s\ndrm-pdev:\t0000:00:02.0\n" +
	"drm-total-system0:\t10 MiB\ndrm-engine-render:\t%d ns\ndrm-engine-copy:\t0 ns\ndrm-engine-video:\t%d ns\ndrm-engine-capacity-video:\t2\n"
const amdInfo = "pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t%s\ndrm-pdev:\t0000:03:00.0\npasid:\t1\ndrm-memory-vram:\t10 KiB\n" +
	"drm-engine-gfx:\t%d ns\ndrm-engine-enc:\t%d ns\n"
const xeInfo = "pos:\t0\ndrm-driver:\txe\ndrm-client-id:\t%s\ndrm-pdev:\t0000:00:02.0\ndrm-cycles-vcs:\t%d\ndrm-total-cycles-vcs:\t%d\n" +
	"drm-engine-capacity-vcs:\t2\ndrm-cycles-rcs:\t0\ndrm-total-cycles-rcs:\t%[3]d\n"

func (b *box) gpuBox(driver, address string) {
	b.card("renderD128", address, driver)
	b.container("app-film", 1, 1, 0, 0)
	b.container("app-photos", 1, 1, 0, 0)
	b.container("app-notes", 1, 1, 0, 0)
	b.instances = map[Key]Instance{{"default", "app-film"}: {GPU: true}, {"default", "app-photos"}: {GPU: true}, {"default", "app-notes"}: {}}
}

func gpuOf(t *testing.T, live *Live, name string) string {
	t.Helper()
	p := find(t, live, "default", name).GPUPercent
	if !p.Present {
		return "absent"
	}
	return num(p.Value)
}

func TestGPUIntelI915(t *testing.T) {
	b := newBox(t)
	b.gpuBox("i915", "0000:00:02.0")
	b.process("app-film", "10", fmt.Sprintf(i915Info, "7", 1_000, 5_000_000_000))
	before := b.read()
	b.now = b.now.Add(10 * time.Second)
	// One client behind three descriptors of two processes, one of them read a moment later: counted once.
	b.process("app-film", "10", fmt.Sprintf(i915Info, "7", 1_000_001_000, 11_000_000_000), fmt.Sprintf(i915Info, "7", 1_000_001_000, 11_000_000_000))
	b.process("app-film/system.slice/film.service", "11", fmt.Sprintf(i915Info, "7", 1_000_001_000, 10_999_000_000))
	b.process("app-film", "11")
	// A second client that opened the GPU since: all of its use is new.
	b.process("app-photos", "12", fmt.Sprintf(i915Info, "9", 2_000_000_000, 0))
	// A container without a GPU is never looked into.
	b.process("app-notes", "13", fmt.Sprintf(i915Info, "10", 2_000_000_000, 0))
	live := between(before, b.read(), 4)
	if got := gpuOf(t, live, "app-film"); got != "30" { // 6 s on 2 video engines in 10 s
		t.Errorf("film %s", got)
	}
	if got := gpuOf(t, live, "app-photos"); got != "20" {
		t.Errorf("photos %s", got)
	}
	if got := gpuOf(t, live, "app-notes"); got != "absent" {
		t.Errorf("notes %s", got)
	}
	want(t, "box", live.Box.GPUPercent, "30")
	if len(live.GPUs) != 1 || live.GPUs[0].Address != "0000:00:02.0" || live.GPUs[0].Driver != "i915" || num(live.GPUs[0].Percent) != "30" {
		t.Errorf("%+v", live.GPUs)
	}
}

func TestGPUAMDAndAValueThatStepsBack(t *testing.T) {
	b := newBox(t)
	b.gpuBox("amdgpu", "0000:03:00.0")
	b.process("app-film", "10", fmt.Sprintf(amdInfo, "7", 8_000_000_000, 0))
	first := b.read()
	b.now = b.now.Add(10 * time.Second)
	b.process("app-film", "10", fmt.Sprintf(amdInfo, "7", 7_000_000_000, 1_000_000_000))
	second := b.read()
	live := between(first, second, 4)
	if got := gpuOf(t, live, "app-film"); got != "10" {
		t.Errorf("stepped back: %s", got)
	}
	b.now = b.now.Add(10 * time.Second)
	b.process("app-film", "10", fmt.Sprintf(amdInfo, "7", 10_000_000_000, 1_000_000_000))
	if got := gpuOf(t, between(second, b.read(), 4), "app-film"); got != "20" { // from 8, the larger, not from 7
		t.Errorf("after stepping back: %s", got)
	}
}

// amdgpu leaves out every engine a client has not used: a program that only holds the card open is one that uses 0 of
// it, not a driver that doesn't tell.
func TestGPUAMDHeldOpenWithoutUse(t *testing.T) {
	const idle = "pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t%s\ndrm-pdev:\t0000:03:00.0\npasid:\t2\ndrm-memory-vram:\t64 KiB\n"
	for _, holder := range []string{"app-photos", "app-film"} { // another app, and the busy one itself
		b := newBox(t)
		b.gpuBox("amdgpu", "0000:03:00.0")
		b.process("app-film", "10", fmt.Sprintf(amdInfo, "7", 1_000_000_000, 0))
		b.process(holder, "20", fmt.Sprintf(idle, "8"))
		before := b.read()
		b.now = b.now.Add(10 * time.Second)
		b.process("app-film", "10", fmt.Sprintf(amdInfo, "7", 6_000_000_000, 0))
		live := between(before, b.read(), 4)
		if film, photos := gpuOf(t, live, "app-film"), gpuOf(t, live, "app-photos"); film != "50" || photos != "0" {
			t.Errorf("held by %s: film %s, photos %s", holder, film, photos)
		}
		want(t, "box", live.Box.GPUPercent, "50")
		if len(live.GPUs) != 1 || num(live.GPUs[0].Percent) != "50" {
			t.Errorf("held by %s: %+v", holder, live.GPUs)
		}
	}
}

// Intel's drivers name every engine, also an unused one: none at all is a kernel that doesn't tell.
func TestGPUIntelWithoutEnginesIsNotKnown(t *testing.T) {
	for _, driver := range []string{"i915", "xe"} {
		b := newBox(t)
		b.gpuBox(driver, "0000:00:02.0")
		b.process("app-film", "10", "drm-driver:\t"+driver+"\ndrm-client-id:\t3\ndrm-pdev:\t0000:00:02.0\n")
		before := b.read()
		b.now = b.now.Add(10 * time.Second)
		live := between(before, b.read(), 4)
		if got := gpuOf(t, live, "app-film"); got != "null" {
			t.Errorf("%s: %s", driver, got)
		}
		want(t, driver, live.Box.GPUPercent, "null")
	}
}

func TestGPUIntelXeCycles(t *testing.T) {
	b := newBox(t)
	b.gpuBox("xe", "0000:00:02.0")
	b.process("app-film", "10", fmt.Sprintf(xeInfo, "7", 1000, 100_000))
	before := b.read()
	b.now = b.now.Add(10 * time.Second)
	b.process("app-film", "10", fmt.Sprintf(xeInfo, "7", 101_000, 300_000))
	live := between(before, b.read(), 4)
	if got := gpuOf(t, live, "app-film"); got != "25" { // 100000 of 200000 cycles, 2 engines
		t.Errorf("xe: %s", got)
	}
	if got := gpuOf(t, live, "app-photos"); got != "0" { // it has the GPU and doesn't use it
		t.Errorf("idle: %s", got)
	}
}

func TestGPUDriverWithoutCounters(t *testing.T) {
	b := newBox(t)
	b.gpuBox("panfrost", "0000:05:00.0")
	info := "drm-driver:\tpanfrost\ndrm-client-id:\t3\n"
	b.process("app-film", "10", info)
	before := b.read()
	b.now = b.now.Add(10 * time.Second)
	live := between(before, b.read(), 4)
	if got := gpuOf(t, live, "app-film"); got != "null" {
		t.Errorf("no counters: %s", got)
	}
	for _, card := range live.GPUs {
		if card.Percent != nil {
			t.Errorf("%+v", card)
		}
	}
	want(t, "box", live.Box.GPUPercent, "null")
}

func TestLiveIsSampledOnlyWhenAsked(t *testing.T) {
	b := newBox(t)
	b.container("app-a", 0, 100, 0, 0)
	reads := 0
	inner := b.kernel.Now
	b.kernel.Now = func() time.Time { return inner() }
	c := NewCollector(b.kernel, StorageSource{}, filepath.Join(b.root, "usage"), t.Logf)
	c.sleep = func(d time.Duration) {
		reads++
		b.now = b.now.Add(d)
		b.container("app-a", uint64(d.Microseconds()), 100, 0, 0)
	}
	r, err := c.Live(context.Background())
	if err != nil || r.Schema != Schema || r.Storage != nil || r.CountingSince != "" {
		t.Fatalf("%+v %v", r, err)
	}
	want(t, "one core", find(t, r.Live, "default", "app-a").CPUPercent, "25")
	if again, _ := c.Live(context.Background()); again.Live != r.Live || reads != 1 {
		t.Error("a second caller in the same moment made its own reading")
	}
	b.now = b.now.Add(5 * time.Second)
	b.container("app-a", 500_000+10_000_000, 100, 0, 0)
	r, _ = c.Live(context.Background())
	want(t, "against the last answer", find(t, r.Live, "default", "app-a").CPUPercent, "50")
	b.now = b.now.Add(time.Hour)
	if _, err = c.Live(context.Background()); err != nil || reads != 2 {
		t.Errorf("an old reading was used: %d %v", reads, err)
	}
	b.remove("cgroup")
	b.now = b.now.Add(5 * time.Second)
	if _, err := c.Live(context.Background()); err == nil {
		t.Error("no cgroups gave an answer")
	}
}

func TestPercentPtr(t *testing.T) {
	for in, out := range map[float64]string{-1: "0", 101: "100", 12.345: "12.35", math.NaN(): "null"} {
		if got := num(percentPtr(in)); got != out {
			t.Errorf("%v: %s", in, got)
		}
	}
}
