package usage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Storage is one count of what lies on the box's disks: once an hour, from one `zfs list` per pool and one question
// to the shared PostgreSQL. No folder is ever walked. In each pool, containers + volumes + databases + images + other
// + reserved = used.
type Storage struct {
	CountedAt  string            `json:"counted_at"`
	Pools      []Pool            `json:"pools"`
	Containers []StoredContainer `json:"containers"`
	Volumes    []StoredVolume    `json:"volumes"`
	// Databases is null when PostgreSQL did not answer; their room is in the main pool's other_bytes then.
	Databases []StoredDatabase `json:"databases"`
	// Problems says what could not be read (its numbers are left out).
	Problems []string `json:"problems,omitempty"`
}

// Pool is one ZFS pool: the box's own (main), or a drive set up for apps.
type Pool struct {
	Name string `json:"name"`
	// IncusPools are the storage locations on it, as Incus and the Control Panel name them.
	IncusPools     []string `json:"incus_pools"`
	Main           bool     `json:"main"`
	UsedBytes      uint64   `json:"used_bytes"`
	AvailableBytes uint64   `json:"available_bytes"`
	// ReservedBytes is room held free for YouEye's own parts, counted as used by ZFS.
	ReservedBytes uint64 `json:"reserved_bytes"`
	// ImageBytes are the images containers are made from: several containers share one.
	ImageBytes uint64 `json:"image_bytes"`
	// OtherBytes is everything else: YouEye's own data, its earlier versions.
	OtherBytes uint64 `json:"other_bytes"`
}

// StoredContainer is a container's own disk (what it changed on its image), stopped ones too.
type StoredContainer struct {
	Project       string `json:"project"`
	Name          string `json:"name"`
	Pool          string `json:"pool"`
	Bytes         uint64 `json:"bytes"`
	SnapshotBytes uint64 `json:"snapshot_bytes"`
}

// StoredVolume is a custom volume: an app's data, a household folder, a Home.
type StoredVolume struct {
	Project       string `json:"project"`
	Pool          string `json:"pool"`
	Name          string `json:"name"`
	Bytes         uint64 `json:"bytes"`
	SnapshotBytes uint64 `json:"snapshot_bytes"`
}

// StoredDatabase is one database of the shared PostgreSQL. SizeBytes is what PostgreSQL says; Bytes its part of the
// room really taken, as ZFS compresses.
type StoredDatabase struct {
	Name      string `json:"name"`
	Bytes     uint64 `json:"bytes"`
	SizeBytes uint64 `json:"size_bytes"`
}

// StorageSource is where a count comes from (tests replace each part).
type StorageSource struct {
	// Pools are Incus's storage pools: name → ZFS dataset.
	Pools func(ctx context.Context) (map[string]string, error)
	// ZFS answers `zfs list -Hp -r -t filesystem,volume -o <zfsColumns> <pool>`.
	ZFS func(ctx context.Context, pool string) (string, error)
	// Databases are the shared PostgreSQL's sizes.
	Databases func(ctx context.Context) (map[string]uint64, error)
	// MainPool is the box's own pool, DataMount where the dataset with PostgreSQL's files is mounted.
	MainPool, DataMount string
}

const zfsColumns = "name,used,available,usedbydataset,usedbysnapshots,usedbyrefreservation,logicalreferenced,mountpoint"

// LiveZFS reads one pool in one go.
func LiveZFS(ctx context.Context, pool string) (string, error) {
	out, err := exec.CommandContext(ctx, "zfs", "list", "-Hp", "-r", "-t", "filesystem,volume", "-o", zfsColumns, pool).Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return "", fmt.Errorf("zfs list %s: %s", pool, strings.TrimSpace(string(exit.Stderr)))
		}
		return "", fmt.Errorf("zfs list %s: %w", pool, err)
	}
	return string(out), nil
}

// LivePools asks Incus for its ZFS pools.
func LivePools(ctx context.Context) (map[string]string, error) {
	var list []struct {
		Name   string            `json:"name"`
		Driver string            `json:"driver"`
		Config map[string]string `json:"config"`
	}
	if err := incusGet(ctx, "/1.0/storage-pools?recursion=1", &list); err != nil {
		return nil, err
	}
	pools := map[string]string{}
	for _, p := range list {
		dataset := p.Config["zfs.pool_name"]
		if dataset == "" {
			dataset = p.Config["source"]
		}
		if p.Driver == "zfs" && dataset != "" && !strings.HasPrefix(dataset, "/") {
			pools[p.Name] = dataset
		}
	}
	return pools, nil
}

// LiveInstances asks Incus which containers there are and which hold a GPU. Never with recursion=2: that makes Incus
// measure every one of them.
func LiveInstances(ctx context.Context) (map[Key]Instance, error) {
	var list []struct {
		Name    string                       `json:"name"`
		Project string                       `json:"project"`
		Devices map[string]map[string]string `json:"expanded_devices"`
	}
	if err := incusGet(ctx, "/1.0/instances?recursion=1&all-projects=true", &list); err != nil {
		return nil, err
	}
	instances := map[Key]Instance{}
	for _, i := range list {
		gpu := false
		for _, d := range i.Devices {
			gpu = gpu || d["type"] == "gpu" || strings.HasPrefix(d["source"], "/dev/dri") || strings.HasPrefix(d["path"], "/dev/dri")
		}
		instances[Key{Project: i.Project, Name: i.Name}] = Instance{GPU: gpu}
	}
	return instances, nil
}

func incusGet(ctx context.Context, path string, into any) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "incus", "query", path).Output()
	if err != nil {
		return fmt.Errorf("incus query %s: %w", path, err)
	}
	return json.Unmarshal(out, into)
}

type dataset struct {
	name, mountpoint                              string
	used, available, own, snapshots, ref, logical uint64
}

func (d dataset) taken() uint64 { return d.own + d.snapshots + d.ref }

func parseDatasets(out string) ([]dataset, error) {
	var list []dataset
	for _, line := range strings.Split(strings.TrimRight(out, "\n"), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) != 8 {
			return nil, fmt.Errorf("zfs list answered %q", line)
		}
		d := dataset{name: fields[0], mountpoint: fields[7]}
		for i, into := range []*uint64{&d.used, &d.available, &d.own, &d.snapshots, &d.ref, &d.logical} {
			v, err := strconv.ParseUint(fields[i+1], 10, 64)
			if err != nil && fields[i+1] != "-" {
				return nil, fmt.Errorf("zfs list answered %q", line)
			}
			*into = v
		}
		list = append(list, d)
	}
	return list, nil
}

// Count makes one count.
func (s StorageSource) Count(ctx context.Context, now time.Time) (*Storage, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	result := &Storage{CountedAt: stamp(now), Pools: []Pool{}, Containers: []StoredContainer{}, Volumes: []StoredVolume{}}
	incusPools, err := s.Pools(ctx)
	if err != nil {
		return nil, err
	}
	byPool := map[string]map[string]string{s.MainPool: {}} // ZFS pool → Incus pool → dataset
	for name, ds := range incusPools {
		pool, _, _ := strings.Cut(ds, "/")
		if byPool[pool] == nil {
			byPool[pool] = map[string]string{}
		}
		byPool[pool][name] = ds
	}
	sizes, err := s.Databases(ctx)
	if err != nil {
		result.Problems = append(result.Problems, databasesProblem)
	}
	pools := make([]string, 0, len(byPool))
	for name := range byPool {
		pools = append(pools, name)
	}
	sort.Strings(pools)
	for _, name := range pools {
		out, err := s.ZFS(ctx, name)
		var list []dataset
		if err == nil {
			list, err = parseDatasets(out)
		}
		if err == nil && (len(list) == 0 || list[0].name != name) {
			err = fmt.Errorf("zfs list %s: the pool is not in the answer", name)
		}
		if err != nil {
			if name == s.MainPool {
				return nil, err
			}
			result.Problems = append(result.Problems, "pool "+name) // a drive that isn't connected
			continue
		}
		s.countPool(result, name, byPool[name], list, sizes)
	}
	return result, nil
}

func (s StorageSource) countPool(result *Storage, name string, incusPools map[string]string, list []dataset, sizes map[string]uint64) {
	pool := Pool{Name: name, Main: name == s.MainPool, UsedBytes: list[0].used, AvailableBytes: list[0].available, IncusPools: []string{}}
	for incusPool := range incusPools {
		pool.IncusPools = append(pool.IncusPools, incusPool)
	}
	sort.Strings(pool.IncusPools)

	containers, volumes := map[string]*StoredContainer{}, map[string]*StoredVolume{}
	var taken uint64
	for _, d := range list {
		taken += d.taken()
		incusPool, kind, rest := place(d.name, incusPools)
		first, _, _ := strings.Cut(rest, "/") // a dataset inside a container's own is the container's
		switch {
		case kind == "images" || kind == "deleted/images":
			pool.ImageBytes += d.taken()
		case (kind == "containers" || kind == "virtual-machines") && rest != "":
			key := splitProject(strings.TrimSuffix(first, ".block"))
			id := incusPool + "/" + key.Project + "/" + key.Name
			if containers[id] == nil {
				containers[id] = &StoredContainer{Project: key.Project, Name: key.Name, Pool: incusPool}
			}
			containers[id].Bytes += d.own + d.ref
			containers[id].SnapshotBytes += d.snapshots
		case kind == "custom" && rest != "":
			key := splitVolume(first)
			id := incusPool + "/" + key.Project + "/" + key.Name
			if volumes[id] == nil {
				volumes[id] = &StoredVolume{Project: key.Project, Name: key.Name, Pool: incusPool}
			}
			volumes[id].Bytes += d.own + d.ref
			volumes[id].SnapshotBytes += d.snapshots
		default:
			pool.OtherBytes += d.taken()
			if pool.Main && d.mountpoint == s.DataMount && sizes != nil {
				result.Databases = shareDatabases(sizes, d)
			}
		}
	}
	if pool.Main {
		for _, db := range result.Databases {
			pool.OtherBytes -= min(pool.OtherBytes, db.Bytes)
		}
	}
	// ZFS counts a promised room as used before anything is in it.
	pool.ReservedBytes = pool.UsedBytes - min(pool.UsedBytes, taken)
	result.Pools = append(result.Pools, pool)
	for _, id := range sortedNames(containers) {
		result.Containers = append(result.Containers, *containers[id])
	}
	for _, id := range sortedNames(volumes) {
		result.Volumes = append(result.Volumes, *volumes[id])
	}
}

func sortedNames[T any](m map[string]T) []string {
	names := make([]string, 0, len(m))
	for name := range m {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// place finds which Incus pool a dataset is in and what it holds there: <pool>/containers/<name>.
func place(name string, incusPools map[string]string) (incusPool, kind, rest string) {
	for pool, root := range incusPools {
		inside, ok := strings.CutPrefix(name, root+"/")
		if !ok {
			continue
		}
		kind, rest, _ = strings.Cut(inside, "/")
		if kind == "deleted" { // still used by a clone or a snapshot
			sub, more, _ := strings.Cut(rest, "/")
			kind, rest = "deleted/"+sub, more
		}
		return pool, kind, rest
	}
	return "", "", ""
}

// splitVolume reads <project>_<volume>: always with the project, and a volume's name may hold an underscore.
func splitVolume(name string) Key {
	project, volume, ok := strings.Cut(name, "_")
	if !ok {
		return Key{Project: "default", Name: name}
	}
	return Key{Project: project, Name: volume}
}

// shareDatabases turns PostgreSQL's sizes into room on the disk: its files lie in YouEye's data dataset, so each takes
// what that dataset's compression leaves of it. Never more than the dataset.
func shareDatabases(sizes map[string]uint64, d dataset) []StoredDatabase {
	var sum uint64
	for _, size := range sizes {
		sum += size
	}
	ratio := 1.0
	if d.logical > 0 {
		ratio = min(1, float64(d.own)/float64(d.logical))
	}
	if sum > 0 {
		ratio = min(ratio, float64(d.own)/float64(sum))
	}
	databases := make([]StoredDatabase, 0, len(sizes))
	for _, name := range sortedNames(sizes) {
		databases = append(databases, StoredDatabase{Name: name, Bytes: uint64(float64(sizes[name]) * ratio), SizeBytes: sizes[name]})
	}
	return databases
}

// databasesProblem is in a count's Problems when PostgreSQL did not answer.
const databasesProblem = "databases"

// parseDatabaseSizes reads psql's "name|bytes" lines; a server WARNING with its DETAIL and HINT shares the output.
func parseDatabaseSizes(out string) (map[string]uint64, error) {
	sizes := map[string]uint64{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		i := strings.LastIndexByte(line, '|')
		if i <= 0 {
			continue
		}
		if size, err := strconv.ParseUint(line[i+1:], 10, 64); err == nil {
			sizes[line[:i]] = size
		}
	}
	if len(sizes) == 0 {
		return nil, fmt.Errorf("psql answered %q", out)
	}
	return sizes, nil
}

// DatabaseSizes asks through query (a function that runs one statement and returns psql's -tA output).
func DatabaseSizes(ctx context.Context, query func(ctx context.Context, sql string) (string, error)) (map[string]uint64, error) {
	out, err := query(ctx, "SELECT datname, pg_database_size(oid) FROM pg_database WHERE NOT datistemplate")
	if err != nil {
		return nil, err
	}
	return parseDatabaseSizes(out)
}
