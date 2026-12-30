// Package usage measures what every container of the box takes: processor, memory and GPU from the kernel (cgroup.go,
// gpu.go), storage from ZFS and the shared PostgreSQL (storage.go), kept for a year (history.go). Spine serves it at
// GET /api/appliance/usage (contracts/spine-cp/usage.json); the Control Panel joins the numbers to apps. Spine only
// knows containers, volumes and databases: whose they are is in the Control Panel's records.
//
// What can't be read is null, never 0. 100 % is the whole box, not one core.
package usage

import (
	"math"
	"sort"
	"time"
)

// Schema names the report's format (v1: only optional fields are ever added).
const Schema = "youeye.usage.v1"

// Key is one container: names repeat between Incus projects.
type Key struct {
	Project string
	Name    string
}

func (k Key) less(o Key) bool {
	if k.Project != o.Project {
		return k.Project < o.Project
	}
	return k.Name < o.Name
}

// Report is the answer of GET /api/appliance/usage: the live numbers, or with ?range= the history. The last hourly
// storage count is in both.
type Report struct {
	Schema string `json:"schema"`
	ReadAt string `json:"read_at"`
	// CountingSince is the oldest kept sample; absent before the first one.
	CountingSince string   `json:"counting_since,omitempty"`
	Live          *Live    `json:"live,omitempty"`
	Storage       *Storage `json:"storage,omitempty"`
	History       *History `json:"history,omitempty"`
}

// Live is what the box takes now, over the last few seconds.
type Live struct {
	Cores int `json:"cores"`
	Box   Box `json:"box"`
	// GPUs is absent on a box without a render node.
	GPUs       []GPU       `json:"gpus,omitempty"`
	Containers []Container `json:"containers"`
}

// Box is the whole box, what runs outside every container included.
type Box struct {
	CPUPercent       *float64 `json:"cpu_percent"`
	MemoryTotalBytes *uint64  `json:"memory_total_bytes"`
	// MemoryUsedBytes is what is not available, without ZFS' cache, which gives way when programs need the room.
	MemoryUsedBytes *uint64 `json:"memory_used_bytes"`
	ZFSCacheBytes   *uint64 `json:"zfs_cache_bytes"`
	SwapTotalBytes  *uint64 `json:"swap_total_bytes"`
	SwapUsedBytes   *uint64 `json:"swap_used_bytes"`
	// GPUPercent is the busiest engine of the busiest GPU; absent without a render node.
	GPUPercent *float64 `json:"gpu_percent,omitempty"`
}

// GPU is one card with a render node.
type GPU struct {
	Address string   `json:"address"`
	Driver  string   `json:"driver"`
	Percent *float64 `json:"percent"`
}

// Container is one running container (a stopped one is not in the list).
type Container struct {
	Project    string   `json:"project"`
	Name       string   `json:"name"`
	CPUPercent *float64 `json:"cpu_percent"`
	// MemoryBytes is the container's memory without the file cache the kernel can drop at once.
	MemoryBytes *uint64 `json:"memory_bytes"`
	SwapBytes   *uint64 `json:"swap_bytes"`
	// GPUPercent is absent for a container without a GPU, null when its driver has no counters.
	GPUPercent OptionalPercent `json:"gpu_percent,omitzero"`
}

// OptionalPercent tells "has no GPU" (left out) from "can't be read" (null).
type OptionalPercent struct {
	Present bool
	Value   *float64
}

// IsZero leaves the field out of the JSON.
func (p OptionalPercent) IsZero() bool { return !p.Present }

// MarshalJSON writes the number or null.
func (p OptionalPercent) MarshalJSON() ([]byte, error) { return marshalPercent(p.Value) }

func round2(v float64) float64 { return math.Round(v*100) / 100 }

func percentPtr(v float64) *float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	v = round2(min(max(v, 0), 100))
	return &v
}

func ptr[T any](v T) *T { return &v }

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339) }

func sortedKeys[T any](m map[Key]T) []Key {
	keys := make([]Key, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].less(keys[j]) })
	return keys
}
