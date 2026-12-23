// Package driveversions keeps Drive's older versions readable inside youeye-drive. Drive's versions are Incus
// snapshots (drive-YYYYMMDD-HHMM, described youeye-drive-version) of the Homes and shared folders, which the Control
// Panel makes. A volume's own .zfs folder can't serve them: ZFS does not mount a snapshot from inside the container,
// and the snapshot it mounts is not idmapped like the shifted volume, so every file shows as nobody's. Instead Spine
// mounts each wanted snapshot read-only and idmapped with youeye-drive's own id map at
// Root/<pool>/<volume>/<snapshot>. youeye-drive has Root as one disk device (recursive, rslave), so a mount made or
// let go here reaches the running Drive at once, with the files' real owners.
//
// A mounted snapshot can't be destroyed (ZFS: dataset is busy). Whatever deletes a Drive snapshot or a volume that
// has them lets its mounts go first: the Control Panel through Sync without it (or Release), a restore through
// Release. Snapshots close to their expiry are let go here, so Incus's own expiry finds them free.
package driveversions

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Schema names the request and the answer (v1: only optional fields are ever added).
const Schema = "youeye.drive-versions.v1"

// Description is what the Control Panel writes on each Drive snapshot; a snapshot without it is never mounted.
const Description = "youeye-drive-version"

// DriveContainer is the container whose id map the mounts take.
const DriveContainer = "youeye-drive"

// ExpiryMargin: a snapshot that expires sooner than this is let go (and not mounted), so Incus can delete it.
const ExpiryMargin = 15 * time.Minute

const (
	maxVolumes   = 512
	maxSnapshots = 256
)

var (
	snapshotPattern = regexp.MustCompile(`^drive-[0-9]{8}-[0-9]{4}$`)
	poolPattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`)
	volumePattern   = regexp.MustCompile(`^ye-(home|shared)-([a-z0-9][a-z0-9-]{0,54})$`)
)

// Volume is one Home or shared folder with its Drive snapshots.
type Volume struct {
	Pool      string   `json:"pool"`
	Volume    string   `json:"volume"`
	Snapshots []string `json:"snapshots"`
	// Keep, in a request: the volume's mounts stay as they are (the Control Panel could not read its snapshots now).
	Keep bool `json:"keep,omitempty"`
}

// Request is the whole wanted state: every volume with the snapshots to keep mounted. Anything mounted under Root
// that it doesn't name is let go.
type Request struct {
	Schema  string   `json:"schema"`
	Volumes []Volume `json:"volumes"`
}

// Result is what is mounted after a Sync (or a Release), and what could not be done.
type Result struct {
	Schema   string   `json:"schema"`
	Root     string   `json:"root"`
	Mounted  []Volume `json:"mounted"`
	Problems []string `json:"problems,omitempty"`
}

// RequestError is a request Spine refuses as it is (400).
type RequestError struct{ Message string }

func (e *RequestError) Error() string { return e.Message }

// Host is how the mounts are made (tests replace each part).
type Host struct {
	// Root is the folder the snapshots are mounted under (youeye-drive's device); RawRoot holds a snapshot's plain
	// mount for the moment its idmapped one is made.
	Root, RawRoot string
	// StateFile keeps the id map the mounts were made with (in /run: gone with the mounts at a reboot).
	StateFile string
	// Query answers an Incus API GET into `into`; absent is true for a 404.
	Query func(ctx context.Context, path string, into any) (absent bool, err error)
	// Run runs a command (mount, umount).
	Run func(ctx context.Context, name string, args ...string) error
	// MountInfo reads /proc/self/mountinfo.
	MountInfo func() ([]byte, error)
	Now       func() time.Time
}

// Live is the running box.
func Live() Host {
	return Host{
		Root:      "/var/lib/youeye/drive-versions",
		RawRoot:   "/run/youeye/drive-versions-raw",
		StateFile: "/run/youeye/drive-versions.json",
		Query: func(ctx context.Context, path string, into any) (bool, error) {
			out, err := exec.CommandContext(ctx, "incus", "query", path).CombinedOutput()
			if err != nil {
				text := strings.TrimSpace(string(out))
				if strings.Contains(strings.ToLower(text), "not found") {
					return true, nil
				}
				return false, fmt.Errorf("incus query %s: %v: %s", path, err, text)
			}
			return false, json.Unmarshal(out, into)
		},
		Run: func(ctx context.Context, name string, args ...string) error {
			out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
			if err != nil {
				return fmt.Errorf("%s %s: %v: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
			}
			return nil
		},
		MountInfo: func() ([]byte, error) { return os.ReadFile("/proc/self/mountinfo") },
		Now:       time.Now,
	}
}

// mu keeps one change of the mounts at a time (a Sync, a Release, a restore's Release).
var mu sync.Mutex

type state struct {
	IDMap string `json:"idmap"`
}

// Validate refuses a request Spine can't take as it is.
func (r Request) Validate() error {
	if r.Schema != Schema {
		return &RequestError{"the request's schema is not " + Schema}
	}
	if len(r.Volumes) > maxVolumes {
		return &RequestError{"too many volumes"}
	}
	seen := map[string]bool{}
	for _, v := range r.Volumes {
		if err := validVolume(v.Pool, v.Volume); err != nil {
			return err
		}
		if seen[v.Pool+"/"+v.Volume] {
			return &RequestError{"volume " + v.Volume + " is listed twice"}
		}
		seen[v.Pool+"/"+v.Volume] = true
		if len(v.Snapshots) > maxSnapshots {
			return &RequestError{"too many snapshots of " + v.Volume}
		}
		for _, s := range v.Snapshots {
			if !snapshotPattern.MatchString(s) {
				return &RequestError{fmt.Sprintf("%q is not a Drive snapshot name", s)}
			}
		}
	}
	return nil
}

func validVolume(pool, volume string) error {
	if !poolPattern.MatchString(pool) || !volumePattern.MatchString(volume) || len(volume) > 63 {
		return &RequestError{fmt.Sprintf("%q is not a Home or shared folder volume", pool+"/"+volume)}
	}
	return nil
}

type incusPool struct {
	Driver string            `json:"driver"`
	Config map[string]string `json:"config"`
}

type incusVolume struct {
	Name   string            `json:"name"`
	Config map[string]string `json:"config"`
}

type incusSnapshot struct {
	Name        string    `json:"name"`
	Description string    `json:"description"`
	ExpiresAt   time.Time `json:"expires_at"`
}

type incusInstance struct {
	Config map[string]string `json:"config"`
}

// driveVolume says whether Incus has the volume as a Home or a shared folder (its kind matches its name).
func driveVolume(v incusVolume) bool {
	m := volumePattern.FindStringSubmatch(v.Name)
	if m == nil {
		return false
	}
	switch m[1] {
	case "home":
		return v.Config["user.youeye.kind"] == "home" && v.Config["user.youeye.person"] == m[2]
	case "shared":
		return v.Config["user.youeye.kind"] == "shared" && v.Config["user.youeye.storage_group"] == m[2]
	}
	return false
}

// IDMap is youeye-drive's id map (volatile.idmap.current) in mount's X-mount.idmap form ("u:0:1000000:1000000000
// g:0:1000000:1000000000"): a file owned by id n on the volume shows as n inside Drive, as on its shifted mounts.
func (h Host) IDMap(ctx context.Context) (string, error) {
	var instance incusInstance
	absent, err := h.Query(ctx, "/1.0/instances/"+DriveContainer, &instance)
	if err != nil {
		return "", err
	}
	if absent {
		return "", errors.New(DriveContainer + " is not there")
	}
	return parseIDMap(instance.Config["volatile.idmap.current"])
}

func parseIDMap(raw string) (string, error) {
	var entries []struct {
		Isuid, Isgid bool
		Hostid, Nsid int64
		Maprange     int64
	}
	if err := json.Unmarshal([]byte(raw), &entries); err != nil || len(entries) == 0 {
		return "", errors.New(DriveContainer + " has no id map")
	}
	var parts []string
	for _, e := range entries {
		if e.Hostid < 0 || e.Nsid < 0 || e.Maprange <= 0 {
			return "", errors.New(DriveContainer + " has an invalid id map")
		}
		for _, kind := range []struct {
			on  bool
			tag string
		}{{e.Isuid, "u"}, {e.Isgid, "g"}} {
			if kind.on {
				parts = append(parts, fmt.Sprintf("%s:%d:%d:%d", kind.tag, e.Nsid, e.Hostid, e.Maprange))
			}
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, " "), nil
}

// mounts are the snapshot mounts under Root now: "<pool>/<volume>/<snapshot>".
func (h Host) mounts() (map[string]bool, error) {
	return h.mountsUnder(h.Root, 3)
}

// mountsUnder are the mount points under dir, depth names deep, relative to it.
func (h Host) mountsUnder(dir string, depth int) (map[string]bool, error) {
	raw, err := h.MountInfo()
	if err != nil {
		return nil, err
	}
	found := map[string]bool{}
	prefix := filepath.Clean(dir) + "/"
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 5 {
			continue
		}
		point := strings.ReplaceAll(fields[4], `\040`, " ")
		rel, ok := strings.CutPrefix(point, prefix)
		if !ok {
			continue
		}
		if len(strings.Split(rel, "/")) == depth {
			found[rel] = true
		}
	}
	return found, scanner.Err()
}

// sweepRaw lets go of plain snapshot mounts a mount cut short left under RawRoot (each is only there for the moment
// its idmapped mount is made): left, they would keep their snapshot busy until the next reboot.
func (h Host) sweepRaw(ctx context.Context) []string {
	left, err := h.mountsUnder(h.RawRoot, 1)
	if err != nil {
		return []string{err.Error()}
	}
	var problems []string
	for name := range left {
		raw := filepath.Join(h.RawRoot, name)
		if err := h.Run(ctx, "umount", "-l", raw); err != nil {
			problems = append(problems, err.Error())
			continue
		}
		_ = os.Remove(raw)
	}
	return problems
}

func (h Host) readState() state {
	var s state
	raw, err := os.ReadFile(h.StateFile)
	if err == nil {
		_ = json.Unmarshal(raw, &s)
	}
	return s
}

func (h Host) writeState(s state) error {
	if err := os.MkdirAll(filepath.Dir(h.StateFile), 0o755); err != nil {
		return err
	}
	raw, _ := json.Marshal(s)
	tmp := h.StateFile + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, h.StateFile)
}

// ensureRoot makes Root a plain root-owned folder (never a link), open for Drive to look in and nothing else.
func (h Host) ensureRoot() error {
	if err := ensureDir(filepath.Dir(h.Root), 0o755, false); err != nil {
		return err
	}
	return ensureDir(h.Root, 0o755, true)
}

// ensureDir makes one folder (its parent exists) or checks the one there is a folder and not a link.
func ensureDir(path string, mode os.FileMode, fixMode bool) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.Mkdir(path, mode); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err = os.Lstat(path)
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s is not a folder", path)
	}
	if fixMode && info.Mode().Perm() != mode {
		return os.Chmod(path, mode)
	}
	return nil
}

// target is where a snapshot is mounted, its two folders above made (never through a link).
func (h Host) target(pool, volume, snapshot string) (string, error) {
	dir := h.Root
	for _, part := range []string{pool, volume} {
		dir = filepath.Join(dir, part)
		if err := ensureDir(dir, 0o755, false); err != nil {
			return "", err
		}
	}
	// Closed to Drive until the snapshot is mounted over it: open, it would look like a folder that was empty then.
	dir = filepath.Join(dir, snapshot)
	return dir, ensureDir(dir, 0, true)
}

// unmount lets one snapshot mount go: at once when nothing has a file open in it, else lazily (it is gone from
// Drive's view at once, and its snapshot can be deleted once the last file is closed).
func (h Host) unmount(ctx context.Context, rel string) error {
	path := filepath.Join(h.Root, rel)
	if err := h.Run(ctx, "umount", path); err != nil {
		if lazy := h.Run(ctx, "umount", "-l", path); lazy != nil {
			return err
		}
	}
	_ = os.Remove(path)
	_ = os.Remove(filepath.Dir(path))
	_ = os.Remove(filepath.Dir(filepath.Dir(path)))
	return nil
}

// mount mounts one snapshot read-only at its place under Root, with Drive's id map.
func (h Host) mount(ctx context.Context, dataset, pool, volume, snapshot, idmap string) error {
	target, err := h.target(pool, volume, snapshot)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(h.RawRoot, 0o700); err != nil {
		return err
	}
	suffix := make([]byte, 6)
	_, _ = rand.Read(suffix)
	raw := filepath.Join(h.RawRoot, hex.EncodeToString(suffix))
	if err := os.Mkdir(raw, 0o700); err != nil {
		return err
	}
	defer os.Remove(raw)
	if err := h.Run(ctx, "mount", "-t", "zfs", "-o", "ro", dataset+"@snapshot-"+snapshot, raw); err != nil {
		_ = os.Remove(target)
		return err
	}
	// The plain mount always goes, also when the request was cut off in between (a cancelled context would run no
	// umount at all and leave the snapshot busy).
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
	defer cancel()
	bindErr := h.Run(ctx, "mount", "--bind", "-o", "ro,X-mount.idmap="+idmap, raw, target)
	if err := h.Run(cleanup, "umount", raw); err != nil {
		_ = h.Run(cleanup, "umount", "-l", raw)
	}
	if bindErr != nil {
		_ = os.Remove(target)
	}
	return bindErr
}

// unreadPool stands for a pool Incus could not be asked about.
const unreadPool = "\x00unread"

// wanted works out, for each volume asked for, its dataset and the snapshots that may be mounted: those Incus has
// as Drive's own (the description), not about to expire. A volume Incus doesn't have as a Home or shared folder, or
// not on ZFS, mounts nothing.
func (h Host) wanted(ctx context.Context, request Request, problems *[]string) (map[string]string, map[string]bool) {
	datasets := map[string]string{} // pool/volume -> dataset
	keep := map[string]bool{}       // pool/volume/snapshot
	pools := map[string]string{}    // pool -> zfs.pool_name, "" when not ZFS
	now := h.Now()
	for _, v := range request.Volumes {
		if v.Keep {
			keep[v.Pool+"/"+v.Volume+"/*"] = true
			continue
		}
		poolDataset, known := pools[v.Pool]
		if !known {
			var pool incusPool
			absent, err := h.Query(ctx, "/1.0/storage-pools/"+v.Pool, &pool)
			switch {
			case err != nil:
				*problems = append(*problems, err.Error())
				// Its volumes' mounts stay as they are while Incus can't be asked.
				poolDataset = unreadPool
			case absent:
				*problems = append(*problems, "storage pool "+v.Pool+" is not there")
			case pool.Driver != "zfs":
				*problems = append(*problems, "storage pool "+v.Pool+" is not on ZFS")
			default:
				poolDataset = pool.Config["zfs.pool_name"]
				if poolDataset == "" {
					poolDataset = pool.Config["source"]
				}
			}
			pools[v.Pool] = poolDataset
		}
		key := v.Pool + "/" + v.Volume
		if poolDataset == unreadPool {
			keep[key+"/*"] = true
			continue
		}
		if poolDataset == "" {
			continue
		}
		if isHeld(v.Pool, v.Volume) {
			*problems = append(*problems, v.Volume+" is being restored")
			continue
		}
		var volume incusVolume
		absent, err := h.Query(ctx, "/1.0/storage-pools/"+v.Pool+"/volumes/custom/"+v.Volume, &volume)
		if err != nil {
			*problems = append(*problems, err.Error())
			keep[key+"/*"] = true
			continue
		}
		if absent || !driveVolume(volume) {
			*problems = append(*problems, v.Volume+" is not a Home or shared folder on "+v.Pool)
			continue
		}
		datasets[key] = poolDataset + "/custom/default_" + v.Volume
		var snapshots []incusSnapshot
		if _, err := h.Query(ctx, "/1.0/storage-pools/"+v.Pool+"/volumes/custom/"+v.Volume+"/snapshots?recursion=1", &snapshots); err != nil {
			*problems = append(*problems, err.Error())
			// The volume's mounts stay as they are when its snapshots can't be read.
			keep[key+"/*"] = true
			continue
		}
		have := map[string]incusSnapshot{}
		for _, s := range snapshots {
			name := s.Name
			if i := strings.LastIndex(name, "/"); i >= 0 {
				name = name[i+1:]
			}
			have[name] = s
		}
		for _, name := range v.Snapshots {
			s, ok := have[name]
			if !ok || s.Description != Description {
				continue
			}
			if !s.ExpiresAt.IsZero() && s.ExpiresAt.Year() > 1 && s.ExpiresAt.Before(now.Add(ExpiryMargin)) {
				continue
			}
			keep[key+"/"+name] = true
		}
	}
	return datasets, keep
}

// Sync brings the mounts under Root to the request: each Drive snapshot it names is mounted, and everything else
// under Root is let go.
func (h Host) Sync(ctx context.Context, request Request) (Result, error) {
	if err := request.Validate(); err != nil {
		return Result{}, err
	}
	mu.Lock()
	defer mu.Unlock()
	if err := h.ensureRoot(); err != nil {
		return Result{}, err
	}
	idmap, err := h.IDMap(ctx)
	if err != nil {
		return Result{}, err
	}
	problems := h.sweepRaw(ctx)
	current, err := h.mounts()
	if err != nil {
		return Result{}, err
	}
	// Mounts made with another id map (youeye-drive made again with another one) are all made again. One that can't go
	// now keeps the old map on record, so the next Sync tries again.
	settled := true
	if previous := h.readState(); previous.IDMap != idmap {
		for rel := range current {
			if err := h.unmount(ctx, rel); err != nil {
				problems = append(problems, err.Error())
				settled = false
			}
		}
		if current, err = h.mounts(); err != nil {
			return Result{}, err
		}
	}
	if settled {
		if err := h.writeState(state{IDMap: idmap}); err != nil {
			return Result{}, err
		}
	}
	datasets, keep := h.wanted(ctx, request, &problems)
	for rel := range current {
		parts := strings.Split(rel, "/")
		if keep[rel] || keep[parts[0]+"/"+parts[1]+"/*"] {
			continue
		}
		if err := h.unmount(ctx, rel); err != nil {
			problems = append(problems, err.Error())
		}
	}
	for rel := range keep {
		parts := strings.Split(rel, "/")
		if parts[2] == "*" || current[rel] {
			continue
		}
		if err := h.mount(ctx, datasets[parts[0]+"/"+parts[1]], parts[0], parts[1], parts[2], idmap); err != nil {
			problems = append(problems, err.Error())
		}
	}
	h.tidy()
	return h.result(problems)
}

// Release lets go of a volume's mounts (all of them, or only the snapshots named), before the volume or those
// snapshots are deleted, renamed or replaced.
func (h Host) Release(ctx context.Context, pool, volume string, snapshots []string) (Result, error) {
	if err := validVolume(pool, volume); err != nil {
		return Result{}, err
	}
	for _, s := range snapshots {
		if !snapshotPattern.MatchString(s) {
			return Result{}, &RequestError{fmt.Sprintf("%q is not a Drive snapshot name", s)}
		}
	}
	mu.Lock()
	defer mu.Unlock()
	current, err := h.mounts()
	if err != nil {
		return Result{}, err
	}
	only := map[string]bool{}
	for _, s := range snapshots {
		only[s] = true
	}
	var problems []string
	for rel := range current {
		parts := strings.Split(rel, "/")
		if parts[0] != pool || parts[1] != volume || (len(only) > 0 && !only[parts[2]]) {
			continue
		}
		if err := h.unmount(ctx, rel); err != nil {
			problems = append(problems, err.Error())
		}
	}
	h.tidy()
	result, err := h.result(problems)
	if err == nil && len(problems) > 0 {
		return result, fmt.Errorf("Drive's older versions of %s could not all be let go: %s", volume, strings.Join(problems, "; "))
	}
	return result, err
}

// tidy removes folders under Root that hold no mount (left by a mount that went or failed).
func (h Host) tidy() {
	current, err := h.mounts()
	if err != nil {
		return
	}
	pools, _ := os.ReadDir(h.Root)
	for _, pool := range pools {
		if !pool.IsDir() {
			continue
		}
		poolDir := filepath.Join(h.Root, pool.Name())
		volumes, _ := os.ReadDir(poolDir)
		for _, volume := range volumes {
			if !volume.IsDir() {
				continue
			}
			volumeDir := filepath.Join(poolDir, volume.Name())
			snapshots, _ := os.ReadDir(volumeDir)
			for _, snapshot := range snapshots {
				if !current[pool.Name()+"/"+volume.Name()+"/"+snapshot.Name()] {
					_ = os.Remove(filepath.Join(volumeDir, snapshot.Name()))
				}
			}
			_ = os.Remove(volumeDir)
		}
		_ = os.Remove(poolDir)
	}
}

func (h Host) result(problems []string) (Result, error) {
	current, err := h.mounts()
	if err != nil {
		return Result{}, err
	}
	byVolume := map[string]*Volume{}
	for rel := range current {
		parts := strings.Split(rel, "/")
		key := parts[0] + "/" + parts[1]
		if byVolume[key] == nil {
			byVolume[key] = &Volume{Pool: parts[0], Volume: parts[1]}
		}
		byVolume[key].Snapshots = append(byVolume[key].Snapshots, parts[2])
	}
	result := Result{Schema: Schema, Root: h.Root, Mounted: []Volume{}, Problems: problems}
	for _, v := range byVolume {
		sort.Strings(v.Snapshots)
		result.Mounted = append(result.Mounted, *v)
	}
	sort.Slice(result.Mounted, func(i, j int) bool {
		return result.Mounted[i].Pool+"/"+result.Mounted[i].Volume < result.Mounted[j].Pool+"/"+result.Mounted[j].Volume
	})
	sort.Strings(result.Problems)
	return result, nil
}

// ReleaseVolume lets go of every Drive version mount of a volume on the running box and holds it: no Sync mounts
// its snapshots again until done is called. A restore calls it before it renames or deletes the volume, and calls
// done once the swap is over. done is safe to call more than once.
func ReleaseVolume(ctx context.Context, pool, volume string) (done func(), err error) {
	return Live().ReleaseAndHold(ctx, pool, volume)
}

// ReleaseAndHold is ReleaseVolume on this Host.
func (h Host) ReleaseAndHold(ctx context.Context, pool, volume string) (func(), error) {
	key := pool + "/" + volume
	heldMu.Lock()
	held[key]++
	heldMu.Unlock()
	var once sync.Once
	done := func() {
		once.Do(func() {
			heldMu.Lock()
			defer heldMu.Unlock()
			if held[key]--; held[key] <= 0 {
				delete(held, key)
			}
		})
	}
	if _, err := h.Release(ctx, pool, volume, nil); err != nil {
		done()
		return func() {}, err
	}
	return done, nil
}

// held are the volumes a restore is replacing: Sync mounts none of their snapshots meanwhile.
var (
	heldMu sync.Mutex
	held   = map[string]int{}
)

func isHeld(pool, volume string) bool {
	heldMu.Lock()
	defer heldMu.Unlock()
	return held[pool+"/"+volume] > 0
}

// Mounted answers what is mounted now, changing nothing.
func (h Host) Mounted() (Result, error) {
	mu.Lock()
	defer mu.Unlock()
	return h.result(nil)
}
