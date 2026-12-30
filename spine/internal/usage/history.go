package usage

import (
	"encoding/binary"
	"math"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// History is one period: every list has one value per step, from From on; null where nothing was measured. A value is
// the step's average over the whole box's samples, so containers add up to the box; the highest is each one's own.
type History struct {
	Range string `json:"range"`
	From  string `json:"from"`
	To    string `json:"to"`
	// StepSeconds is the step of processor, memory and GPU; storage is counted once an hour and has its own.
	StepSeconds        int64              `json:"step_seconds"`
	StorageStepSeconds int64              `json:"storage_step_seconds"`
	Box                Series             `json:"box"`
	Containers         []ContainerHistory `json:"containers"`
	Storage            StorageHistory     `json:"storage"`
}

// Series is one subject's processor, memory (swap included) and GPU.
type Series struct {
	CPU       []*float64 `json:"cpu_percent"`
	CPUMax    []*float64 `json:"cpu_percent_highest"`
	Memory    []*uint64  `json:"memory_bytes"`
	MemoryMax []*uint64  `json:"memory_bytes_highest"`
	// GPU is absent when the subject had no GPU in the period.
	GPU    []*float64 `json:"gpu_percent,omitempty"`
	GPUMax []*float64 `json:"gpu_percent_highest,omitempty"`
	// The averages of the whole period.
	CPUAverage    *float64 `json:"cpu_percent_average"`
	MemoryAverage *uint64  `json:"memory_bytes_average"`
	GPUAverage    *float64 `json:"gpu_percent_average,omitempty"`
}

// ContainerHistory is one container's period.
type ContainerHistory struct {
	Project string `json:"project"`
	Name    string `json:"name"`
	Series
}

// StorageHistory is the hourly counts of the period: each value is the step's last count.
type StorageHistory struct {
	Pools      []PoolHistory   `json:"pools"`
	Containers []StoredHistory `json:"containers"`
	Volumes    []StoredHistory `json:"volumes"`
	Databases  []StoredHistory `json:"databases"`
}

// PoolHistory is one ZFS pool's use.
type PoolHistory struct {
	Name     string    `json:"name"`
	Used     []*uint64 `json:"used_bytes"`
	Reserved []*uint64 `json:"reserved_bytes"`
	Other    []*uint64 `json:"other_bytes"`
	Images   []*uint64 `json:"image_bytes"`
}

// StoredHistory is what one container, volume or database took. Its snapshots' room is apart, as in the count (Storage).
type StoredHistory struct {
	Project   string    `json:"project,omitempty"`
	Pool      string    `json:"pool,omitempty"`
	Name      string    `json:"name"`
	Bytes     []*uint64 `json:"bytes"`
	Snapshots []*uint64 `json:"snapshot_bytes"`
}

type period struct {
	level             level
	length            time.Duration
	step, storageStep int64
}

var periods = map[string]period{
	"day":   {minuteLevel, 24 * time.Hour, 300, 3600},
	"month": {tenLevel, 31 * 24 * time.Hour, 3 * 3600, 3 * 3600},
	"year":  {hourLevel, 366 * 24 * time.Hour, 24 * 3600, 24 * 3600},
}

// ValidRange says whether ?range= names a period.
func ValidRange(name string) bool { _, ok := periods[name]; return ok }

type stored struct{ a, b uint32 }

// History reads one period.
func (s *Store) History(name string, now time.Time) *History {
	p := periods[name]
	steps := int(int64(p.length/time.Second) / p.step)
	storageSteps := int(int64(p.length/time.Second) / p.storageStep)
	from := floor(now.Unix(), p.step) - int64(steps-1)*p.step
	storageFrom := floor(now.Unix(), p.storageStep) - int64(storageSteps-1)*p.storageStep
	// One more storage step in front: a period's growth starts at its first count.
	storageSteps, storageFrom = storageSteps+1, storageFrom-p.storageStep

	names, minutes := s.view(p.level, from, now)
	_, counts := s.view(storageLevel, storageFrom, now)

	bins := map[uint32][]sums{}
	total := map[uint32]*sums{}
	minutes(func(b []byte) {
		r := parseRecord(b)
		at := int64(r.t)
		if at < from || at > now.Unix() {
			return
		}
		if bins[r.id] == nil {
			bins[r.id], total[r.id] = make([]sums, steps), &sums{}
		}
		bins[r.id][(at-from)/p.step].add(r)
		total[r.id].add(r)
	})
	storage := map[uint32][]*stored{}
	counts(func(b []byte) {
		le := binary.LittleEndian
		at := int64(le.Uint32(b))
		if at < storageFrom || at > now.Unix() {
			return
		}
		id := le.Uint32(b[4:])
		if storage[id] == nil {
			storage[id] = make([]*stored, storageSteps)
		}
		storage[id][(at-storageFrom)/p.storageStep] = &stored{le.Uint32(b[8:]), le.Uint32(b[12:])}
	})

	h := &History{Range: name, From: stamp(time.Unix(from, 0)), To: stamp(now), StepSeconds: p.step, StorageStepSeconds: p.storageStep,
		Containers: []ContainerHistory{},
		Storage:    StorageHistory{Pools: []PoolHistory{}, Containers: []StoredHistory{}, Volumes: []StoredHistory{}, Databases: []StoredHistory{}}}
	subjects := make([]subject, 0, len(names))
	var box uint32
	for sub, id := range names {
		subjects = append(subjects, sub)
		if sub.kind == kindBox {
			box = id
		}
	}
	sort.Slice(subjects, func(i, j int) bool {
		a, b := subjects[i], subjects[j]
		if a.scope != b.scope {
			return a.scope < b.scope
		}
		return a.name < b.name
	})
	whole, wholeTotal := bins[box], total[box]
	if whole == nil {
		whole, wholeTotal = make([]sums, steps), &sums{}
	}
	h.Box = series(whole, whole, wholeTotal, wholeTotal)
	for _, sub := range subjects {
		id := names[sub]
		if sub.kind == kindContainer && bins[id] != nil {
			h.Containers = append(h.Containers, ContainerHistory{Project: sub.scope, Name: sub.name, Series: series(bins[id], whole, total[id], wholeTotal)})
		}
		values := storage[id]
		if values == nil {
			continue
		}
		switch sub.kind {
		case kindPool:
			pool := PoolHistory{Name: sub.name, Used: unit(values, first), Reserved: unit(values, second)}
			others := storage[names[subject{kindOther, "", sub.name}]]
			if others == nil {
				others = make([]*stored, storageSteps)
			}
			pool.Other, pool.Images = unit(others, first), unit(others, second)
			h.Storage.Pools = append(h.Storage.Pools, pool)
		case kindContainer:
			h.Storage.Containers = append(h.Storage.Containers, StoredHistory{Project: sub.scope, Name: sub.name, Bytes: unit(values, first), Snapshots: unit(values, second)})
		case kindVolume:
			pool, project, _ := strings.Cut(sub.scope, "/")
			h.Storage.Volumes = append(h.Storage.Volumes, StoredHistory{Project: project, Pool: pool, Name: sub.name, Bytes: unit(values, first), Snapshots: unit(values, second)})
		case kindDatabase:
			h.Storage.Databases = append(h.Storage.Databases, StoredHistory{Name: sub.name, Bytes: unit(values, first), Snapshots: unit(values, second)})
		}
	}
	return h
}

func first(v *stored) uint64  { return uint64(v.a) }
func second(v *stored) uint64 { return uint64(v.b) }

func unit(values []*stored, of func(*stored) uint64) []*uint64 {
	result := make([]*uint64, len(values))
	for i, v := range values {
		if v != nil {
			result[i] = ptr(of(v) * storageUnit)
		}
	}
	return result
}

func series(bins, box []sums, total, boxTotal *sums) Series {
	n := len(bins)
	s := Series{CPU: make([]*float64, n), CPUMax: make([]*float64, n), Memory: make([]*uint64, n), MemoryMax: make([]*uint64, n)}
	if total.gpus > 0 {
		s.GPU, s.GPUMax = make([]*float64, n), make([]*float64, n)
	}
	for i := range bins {
		b := &bins[i]
		if v, ok := over(b.cpu, b.cpus, box[i].cpus); ok {
			s.CPU[i], s.CPUMax[i] = ptr(percentOf(v)), ptr(percentOf(float64(b.cpuMax)))
		}
		if v, ok := over(b.mem, b.mems, box[i].mems); ok {
			s.Memory[i], s.MemoryMax[i] = ptr(uint64(v)*1024), ptr(uint64(b.memMax)*1024)
		}
		if v, ok := over(b.gpu, b.gpus, box[i].gpus); ok {
			s.GPU[i], s.GPUMax[i] = ptr(percentOf(v)), ptr(percentOf(float64(b.gpuMax)))
		}
	}
	if v, ok := over(total.cpu, total.cpus, boxTotal.cpus); ok {
		s.CPUAverage = ptr(percentOf(v))
	}
	if v, ok := over(total.mem, total.mems, boxTotal.mems); ok {
		s.MemoryAverage = ptr(uint64(v) * 1024)
	}
	if v, ok := over(total.gpu, total.gpus, boxTotal.gpus); ok {
		s.GPUAverage = ptr(percentOf(v))
	}
	return s
}

// percentOf keeps three digits: many small containers must still add up.
func percentOf(hundredths float64) float64 { return math.Round(hundredths*10) / 1000 }

// view is a level at this moment, read without holding up the next sample: the files as long as they are now, then
// what waits in memory.
func (s *Store) view(l level, from int64, now time.Time) (map[subject]uint32, func(each func([]byte))) {
	s.mu.Lock()
	defer s.mu.Unlock()
	names := make(map[subject]uint32, len(s.names))
	for sub, e := range s.names {
		names[sub] = e.ID
	}
	type part struct {
		path string
		size int64
	}
	var parts []part
	for _, file := range s.files(l) {
		start, end, _ := l.span(file)
		if end.Unix() <= from || start.After(now) {
			continue
		}
		path := filepath.Join(s.dir, file)
		if size, ok := fileSize(path); ok {
			parts = append(parts, part{path, size})
		}
	}
	var waiting [][]byte
	for _, file := range sortedNames(s.pending) {
		if strings.HasPrefix(file, l.name+"-") {
			waiting = append(waiting, append([]byte(nil), s.pending[file]...))
		}
	}
	return names, func(each func([]byte)) {
		for _, p := range parts {
			_ = readFile(p.path, l.size, p.size, each)
		}
		for _, records := range waiting {
			for ; len(records) >= l.size; records = records[l.size:] {
				each(records[:l.size])
			}
		}
	}
}
