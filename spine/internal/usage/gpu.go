package usage

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// The kernel tells each open GPU file's use in /proc/<pid>/fdinfo (Documentation/gpu/drm-usage-stats.rst): i915 and
// amdgpu in nanoseconds per engine (drm-engine-<name>), xe in cycles beside the cycles that passed
// (drm-cycles-<name>, drm-total-cycles-<name>). One client is behind several descriptors and processes: it is counted
// once, by its card and client id. A program that opens and closes the GPU between two readings is missed.

// client is one user of one card, in one container.
type client struct {
	container Key
	card, id  string
}

// engineUse is one engine's counter of one client.
type engineUse struct {
	busy  uint64 // ns, or cycles when total is there
	total uint64 // xe: the engine's cycles since boot
	// capacity is how many engines of this name the card has.
	capacity uint64
}

type gpuReading struct {
	clients map[client]map[string]engineUse
	cards   map[string]string // address → driver
	// holders are the containers with a GPU; silent those with a client whose driver tells no engine.
	holders, silent map[Key]bool
	mute            map[string]bool // cards a client of which told no engine
}

// counting are the drivers that tell each client's use. Another one's card is a dash until a client shows counters.
var counting = map[string]bool{"i915": true, "xe": true, "amdgpu": true}

// omitsUnused are the drivers that leave out an engine a client has not used: no engine at all is 0, not a dash.
var omitsUnused = map[string]bool{"amdgpu": true}

// renderNodes are the box's cards an app can use: address → driver. A card that only drives a screen has none.
func (k *Kernel) renderNodes() map[string]string {
	nodes, _ := filepath.Glob(filepath.Join(k.DRIRoot, "renderD*"))
	if len(nodes) == 0 {
		return nil
	}
	cards := map[string]string{}
	for _, node := range nodes {
		device := filepath.Join(k.SysDRMRoot, filepath.Base(node), "device")
		address, err := filepath.EvalSymlinks(device)
		if err != nil {
			address = node
		}
		driver, err := os.Readlink(filepath.Join(device, "driver"))
		if err != nil {
			driver = "unknown"
		}
		cards[filepath.Base(address)] = filepath.Base(driver)
	}
	return cards
}

// readGPU looks only into containers that hold a GPU: reading every process of the box would cost more than all the
// rest together.
func (k *Kernel) readGPU(ctx context.Context, cards map[string]string, names []string, r *reading) *gpuReading {
	g := &gpuReading{clients: map[client]map[string]engineUse{}, cards: cards, holders: map[Key]bool{},
		silent: map[Key]bool{}, mute: map[string]bool{}}
	known := k.known(ctx, func(m map[Key]Instance) bool {
		for key := range r.containers {
			if _, ok := m[key]; !ok {
				return false
			}
		}
		return true
	})
	for _, name := range names {
		key := k.keyOf(ctx, name)
		if _, running := r.containers[key]; !running || !known[key].GPU {
			continue
		}
		g.holders[key] = true
		for _, pid := range pidsOf(filepath.Join(k.CgroupRoot, payloadPrefix+name)) {
			k.readProcess(g, key, pid)
		}
	}
	return g
}

// pidsOf lists the processes of a container: also those in cgroups of its own services.
func pidsOf(dir string) []string {
	var pids []string
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		if data, err := os.ReadFile(filepath.Join(path, "cgroup.procs")); err == nil {
			for _, pid := range strings.Fields(string(data)) {
				if pid != "0" {
					pids = append(pids, pid)
				}
			}
		}
		return nil
	})
	return pids
}

func (k *Kernel) readProcess(g *gpuReading, key Key, pid string) {
	fds, err := os.ReadDir(filepath.Join(k.ProcRoot, pid, "fd"))
	if err != nil {
		return
	}
	for _, fd := range fds {
		target, err := os.Readlink(filepath.Join(k.ProcRoot, pid, "fd", fd.Name()))
		if err != nil || !strings.Contains(target, "/dri/") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(k.ProcRoot, pid, "fdinfo", fd.Name()))
		if err != nil {
			continue
		}
		g.add(key, string(data))
	}
}

func (g *gpuReading) add(key Key, text string) {
	fields := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		if name, value, ok := strings.Cut(line, ":"); ok && strings.HasPrefix(name, "drm-") {
			fields[name] = strings.TrimSpace(value)
		}
	}
	driver, id := fields["drm-driver"], fields["drm-client-id"]
	if driver == "" || id == "" {
		return
	}
	card := fields["drm-pdev"]
	if card == "" {
		card = driver
	}
	g.cards[card] = driver
	engines := map[string]engineUse{}
	for name, value := range fields {
		if engine, ok := strings.CutPrefix(name, "drm-engine-"); ok && !strings.HasPrefix(engine, "capacity-") {
			if v, ok := number(value, " ns"); ok {
				engines[engine] = engineUse{busy: v, capacity: capacity(fields, engine)}
			}
		}
		if engine, ok := strings.CutPrefix(name, "drm-cycles-"); ok {
			busy, a := number(value, "")
			total, b := number(fields["drm-total-cycles-"+engine], "")
			if a && b {
				engines[engine] = engineUse{busy: busy, total: total, capacity: capacity(fields, engine)}
			}
		}
	}
	if len(engines) == 0 && !omitsUnused[driver] {
		g.silent[key], g.mute[card] = true, true
		return
	}
	c := client{container: key, card: card, id: id}
	seen := g.clients[c]
	if seen == nil {
		g.clients[c] = engines
		return
	}
	for engine, use := range engines { // The same client again: the later value wins.
		if was, ok := seen[engine]; !ok || use.busy > was.busy {
			seen[engine] = use
		}
	}
}

func number(value, unit string) (uint64, bool) {
	v, err := strconv.ParseUint(strings.TrimSpace(strings.TrimSuffix(value, unit)), 10, 64)
	return v, err == nil
}

func capacity(fields map[string]string, engine string) uint64 {
	if v, ok := number(fields["drm-engine-capacity-"+engine], ""); ok && v > 0 {
		return v
	}
	return 1
}

type gpuLive struct {
	containers map[Key]OptionalPercent
	cards      []GPU
	box        *float64
}

type engineKey struct{ card, engine string }

// gpuBetween is each container's busiest engine, each card's and the box's; nil without a render node.
func gpuBetween(before, after *reading, elapsedUsec float64) *gpuLive {
	if after.gpu == nil {
		return nil
	}
	now := after.gpu
	live := &gpuLive{containers: map[Key]OptionalPercent{}}
	perContainer := map[Key]map[engineKey]float64{}
	perCard := map[engineKey]float64{}
	comparable := before != nil && before.gpu != nil && elapsedUsec > 0
	for c, engines := range now.clients {
		if !comparable {
			break
		}
		was, seen := before.gpu.clients[c]
		// A client that is new in a container already looked at opened the GPU since then: all of its use is new.
		if !seen && !before.gpu.holders[c.container] {
			continue
		}
		for name, use := range engines {
			old := was[name]
			// A driver may step back a little: the larger value stays, so this never goes below 0.
			busy := use.busy - min(use.busy, old.busy)
			engines[name] = engineUse{busy: max(use.busy, old.busy), total: use.total, capacity: use.capacity}
			var share float64
			switch {
			case use.total == 0:
				share = float64(busy) / (elapsedUsec * 1000 * float64(use.capacity))
			case seen && use.total > old.total:
				share = float64(busy) / (float64(use.total-old.total) * float64(use.capacity))
			}
			key := engineKey{card: c.card, engine: name}
			if perContainer[c.container] == nil {
				perContainer[c.container] = map[engineKey]float64{}
			}
			perContainer[c.container][key] += share * 100
			perCard[key] += share * 100
		}
	}
	for key := range now.holders {
		value := OptionalPercent{Present: true}
		if comparable && before.gpu.holders[key] && !now.silent[key] {
			value.Value = percentPtr(busiest(perContainer[key]))
		}
		live.containers[key] = value
	}
	addresses := make([]string, 0, len(now.cards))
	for address := range now.cards {
		addresses = append(addresses, address)
	}
	sort.Strings(addresses)
	for _, address := range addresses {
		card := GPU{Address: address, Driver: now.cards[address]}
		use, told := cardUse(perCard, address)
		if comparable && !now.mute[address] && (told || counting[card.Driver]) {
			card.Percent = percentPtr(use)
			if live.box == nil || *card.Percent > *live.box {
				live.box = card.Percent
			}
		}
		live.cards = append(live.cards, card)
	}
	return live
}

func busiest(engines map[engineKey]float64) float64 {
	top := 0.0
	for _, share := range engines {
		top = max(top, share)
	}
	return top
}

func cardUse(engines map[engineKey]float64, card string) (top float64, told bool) {
	for key, share := range engines {
		if key.card == card {
			top, told = max(top, share), true
		}
	}
	return top, told
}
