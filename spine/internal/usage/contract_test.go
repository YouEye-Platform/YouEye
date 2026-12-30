package usage

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func contractSource() StorageSource {
	return StorageSource{
		Pools: func(context.Context) (map[string]string, error) {
			return map[string]string{"default": "default/incus"}, nil
		},
		Databases: func(context.Context) (map[string]uint64, error) { return map[string]uint64{"notes": 64 << 20}, nil },
		ZFS: func(context.Context, string) (string, error) {
			return "default\t10737418240\t32212254720\t0\t0\t0\t0\tnone\n" +
				"default/data\t2147483648\t32212254720\t1610612736\t536870912\t0\t3221225472\t/var/lib/youeye\n" +
				"default/incus/containers/app-film\t268435456\t32212254720\t268435456\t0\t0\t0\tlegacy\n" +
				"default/incus/containers/lab_try-one\t67108864\t32212254720\t67108864\t0\t0\t0\tlegacy\n" +
				"default/incus/custom/default_app-film-data\t1610612736\t32212254720\t1073741824\t536870912\t0\t0\tlegacy\n" +
				"default/incus/custom/default_ye-shared-media\t4294967296\t32212254720\t4294967296\t0\t0\t0\tlegacy\n" +
				"default/incus/images/abc\t1073741824\t32212254720\t1073741824\t0\t0\t0\tlegacy\n", nil
		},
		MainPool: "default", DataMount: "/var/lib/youeye",
	}
}

// The Control Panel reads these shapes (contracts/spine-cp/usage.json, usage-history.json); regenerate with
// YOUEYE_UPDATE_CONTRACTS=1 and run its usage specs.
func TestContracts(t *testing.T) {
	b := newBox(t)
	b.gpuBox("i915", "0000:00:02.0")
	b.container("lab_try-one", 0, 40<<20, 0, 0)
	b.remove("cgroup/lxc.payload.app-photos/cpu.stat")
	b.process("app-film", "10", fmt.Sprintf(i915Info, "7", 0, 0))
	b.now = start.Add(10*time.Hour + 30*time.Second)
	c := NewCollector(b.kernel, contractSource(), filepath.Join(b.root, "usage"), t.Logf)
	cpu := uint64(0)
	step := func(d time.Duration) {
		b.now = b.now.Add(d)
		cpu += uint64(d.Microseconds())
		b.container("app-film", cpu, 300<<20, 20<<20, 8<<20)
		b.container("app-notes", cpu/50, 90<<20, 0, 0)
		b.process("app-film", "10", fmt.Sprintf(i915Info, "7", cpu*400, 0))
		b.ticks, b.idle = cpu/20_000, cpu/20_000*2
		b.stat()
	}
	c.countStorage(context.Background(), b.now)
	for range 12 {
		step(time.Minute)
		c.Tick(context.Background())
	}
	c.sleep = step
	live, err := c.Live(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	history := c.History("day")
	cutHistory(history.History)
	for name, value := range map[string]any{"usage.json": live, "usage-history.json": history} {
		got, err := json.MarshalIndent(value, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, '\n')
		path := filepath.Join("..", "..", "..", "contracts", "spine-cp", name)
		if os.Getenv("YOUEYE_UPDATE_CONTRACTS") == "1" {
			if err := os.WriteFile(path, got, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		want, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if string(want) != string(got) {
			t.Fatalf("%s changed; regenerate with YOUEYE_UPDATE_CONTRACTS=1 and run the CP's usage specs\ngot:\n%s", name, got)
		}
	}
}

// cutHistory keeps each list's last three values: a day has 288.
func cutHistory(h *History) {
	h.From = stamp(start.Add(10 * time.Hour))
	cut := func(s *Series) {
		s.CPU, s.CPUMax, s.Memory, s.MemoryMax = last3(s.CPU), last3(s.CPUMax), last3(s.Memory), last3(s.MemoryMax)
		s.GPU, s.GPUMax = last3(s.GPU), last3(s.GPUMax)
	}
	cut(&h.Box)
	for i := range h.Containers {
		cut(&h.Containers[i].Series)
	}
	for i := range h.Storage.Pools {
		p := &h.Storage.Pools[i]
		p.Used, p.Reserved, p.Other, p.Images = last3(p.Used), last3(p.Reserved), last3(p.Other), last3(p.Images)
	}
	for _, list := range [][]StoredHistory{h.Storage.Containers, h.Storage.Volumes, h.Storage.Databases} {
		for i := range list {
			list[i].Bytes, list[i].Snapshots = last3(list[i].Bytes), last3(list[i].Snapshots)
		}
	}
}

func last3[T any](v []*T) []*T {
	if len(v) < 3 {
		return v
	}
	return v[len(v)-3:]
}
