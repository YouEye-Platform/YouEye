package driveversions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var clock = time.Date(2026, 12, 21, 10, 30, 0, 0, time.UTC)

const driveIDMap = `[{"Isuid":true,"Isgid":false,"Hostid":1000000,"Nsid":0,"Maprange":1000000000},` +
	`{"Isuid":false,"Isgid":true,"Hostid":1000000,"Nsid":0,"Maprange":1000000000}]`

// fakeBox is a Host over a temp tree: Incus answers from answers (a path missing from it is a 404), and mount/umount
// edit a fake mountinfo the way the kernel would.
type fakeBox struct {
	t        *testing.T
	host     Host
	answers  map[string]string
	commands []string
	failing  map[string]bool // a command line prefix that fails
	mounts   []string
	// onRun is called with each command line before it runs (a test cuts the request off there).
	onRun func(line string)
}

func newFakeBox(t *testing.T) *fakeBox {
	t.Helper()
	dir := t.TempDir()
	box := &fakeBox{t: t, answers: map[string]string{}, failing: map[string]bool{}}
	box.host = Host{
		Root:      filepath.Join(dir, "lib", "drive-versions"),
		RawRoot:   filepath.Join(dir, "run", "raw"),
		StateFile: filepath.Join(dir, "run", "drive-versions.json"),
		Query: func(_ context.Context, path string, into any) (bool, error) {
			raw, ok := box.answers[path]
			if !ok {
				return true, nil
			}
			if raw == "error" {
				return false, errors.New("incus query " + path + ": refused")
			}
			return false, json.Unmarshal([]byte(raw), into)
		},
		Run:       box.run,
		MountInfo: func() ([]byte, error) { return []byte(strings.Join(box.mounts, "\n") + "\n"), nil },
		Now:       func() time.Time { return clock },
	}
	if err := os.MkdirAll(filepath.Dir(box.host.Root), 0o755); err != nil {
		t.Fatal(err)
	}
	box.answers["/1.0/instances/youeye-drive"] = `{"config":{"volatile.idmap.current":` + quote(driveIDMap) + `}}`
	box.answers["/1.0/storage-pools/default"] = `{"driver":"zfs","config":{"zfs.pool_name":"default/incus"}}`
	return box
}

func quote(s string) string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

func (b *fakeBox) run(ctx context.Context, name string, args ...string) error {
	line := name + " " + strings.Join(args, " ")
	if b.onRun != nil {
		b.onRun(line)
	}
	if ctx.Err() != nil {
		// exec.CommandContext runs nothing on a context that is done.
		return ctx.Err()
	}
	b.commands = append(b.commands, line)
	for prefix := range b.failing {
		if strings.HasPrefix(line, prefix) {
			return fmt.Errorf("%s: refused", line)
		}
	}
	switch name {
	case "mount":
		b.mounts = append(b.mounts, fmt.Sprintf("%d 30 0:%d / %s ro - zfs %s ro", 100+len(b.mounts), 50+len(b.mounts), args[len(args)-1], args[len(args)-2]))
	case "umount":
		target := args[len(args)-1]
		var kept []string
		for _, m := range b.mounts {
			if strings.Fields(m)[4] != target {
				kept = append(kept, m)
			}
		}
		if len(kept) == len(b.mounts) {
			return fmt.Errorf("umount %s: not mounted", target)
		}
		b.mounts = kept
	}
	return nil
}

// volume puts a Home or shared folder on the fake box with its snapshots ("name" = a Drive one expiring in a day,
// "name!" = not described as Drive's, "name~" = expiring within the margin).
func (b *fakeBox) volume(name string, config map[string]string, snapshots ...string) {
	raw, _ := json.Marshal(map[string]any{"name": name, "config": config})
	b.answers["/1.0/storage-pools/default/volumes/custom/"+name] = string(raw)
	var list []map[string]any
	for _, s := range snapshots {
		description, expires := Description, clock.Add(24*time.Hour)
		switch {
		case strings.HasSuffix(s, "!"):
			s, description = strings.TrimSuffix(s, "!"), "made by hand"
		case strings.HasSuffix(s, "~"):
			s, expires = strings.TrimSuffix(s, "~"), clock.Add(5*time.Minute)
		}
		list = append(list, map[string]any{"name": name + "/" + s, "description": description, "expires_at": expires})
	}
	raw, _ = json.Marshal(list)
	b.answers["/1.0/storage-pools/default/volumes/custom/"+name+"/snapshots?recursion=1"] = string(raw)
}

func home(person string) map[string]string {
	return map[string]string{"user.youeye.kind": "home", "user.youeye.person": person}
}

func shared(group string) map[string]string {
	return map[string]string{"user.youeye.kind": "shared", "user.youeye.storage_group": group}
}

func request(volumes ...Volume) Request { return Request{Schema: Schema, Volumes: volumes} }

func (b *fakeBox) mounted() []string {
	var found []string
	for _, m := range b.mounts {
		point := strings.Fields(m)[4]
		if rel, ok := strings.CutPrefix(point, b.host.Root+"/"); ok {
			found = append(found, rel)
		}
	}
	return found
}

func TestParseIDMap(t *testing.T) {
	got, err := parseIDMap(driveIDMap)
	if err != nil || got != "g:0:1000000:1000000000 u:0:1000000:1000000000" {
		t.Fatalf("%q %v", got, err)
	}
	for _, raw := range []string{"", "[]", "not json", `[{"Isuid":true,"Hostid":-1,"Nsid":0,"Maprange":5}]`, `[{"Isuid":true,"Hostid":1,"Nsid":0,"Maprange":0}]`} {
		if _, err := parseIDMap(raw); err == nil {
			t.Fatalf("%q was taken", raw)
		}
	}
}

func TestValidateRefuses(t *testing.T) {
	ok := Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-1000"}}
	if err := request(ok).Validate(); err != nil {
		t.Fatal(err)
	}
	for name, r := range map[string]Request{
		"schema":        {Schema: "other", Volumes: []Volume{ok}},
		"twice":         request(ok, ok),
		"not drive's":   request(Volume{Pool: "default", Volume: "app-jellyfin-config"}),
		"pool":          request(Volume{Pool: "../x", Volume: "ye-home-ada"}),
		"snapshot name": request(Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"snap0"}}),
		"path":          request(Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-1000/../x"}}),
	} {
		var refused *RequestError
		if err := r.Validate(); !errors.As(err, &refused) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

// Each wanted Drive snapshot is mounted read-only and idmapped, through a plain mount that is let go at once; a
// snapshot not described as Drive's, one about to expire, one not named and one Incus doesn't have are not.
func TestSyncMountsDrivesOwnSnapshots(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900", "drive-20261221-1000", "drive-20261220-0000!", "drive-20261219-1030~")
	box.volume("ye-shared-media", shared("media"), "drive-20261221-1000")
	result, err := box.host.Sync(context.Background(), request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900", "drive-20261221-1000", "drive-20261220-0000", "drive-20261219-1030", "drive-20261218-1200"}},
		Volume{Pool: "default", Volume: "ye-shared-media", Snapshots: []string{"drive-20261221-1000"}},
	))
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"pool":"default","volume":"ye-home-ada","snapshots":["drive-20261221-0900","drive-20261221-1000"]},` +
		`{"pool":"default","volume":"ye-shared-media","snapshots":["drive-20261221-1000"]}]`
	if raw, _ := json.Marshal(result.Mounted); string(raw) != want || len(result.Problems) != 0 {
		t.Fatalf("mounted %s problems %v", raw, result.Problems)
	}
	var bind, zfs int
	for _, c := range box.commands {
		if strings.HasPrefix(c, "mount -t zfs -o ro default/incus/custom/default_ye-home-ada@snapshot-drive-20261221-") {
			zfs++
		}
		if strings.HasPrefix(c, "mount --bind -o ro,X-mount.idmap=g:0:1000000:1000000000 u:0:1000000:1000000000 ") {
			bind++
		}
	}
	if zfs != 2 || bind != 3 {
		t.Fatalf("commands: %v", box.commands)
	}
	for _, m := range box.mounts {
		if strings.HasPrefix(strings.Fields(m)[4], box.host.RawRoot) {
			t.Fatalf("a plain mount stayed: %s", m)
		}
	}
	if info, err := os.Stat(box.host.Root); err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("root: %v %v", info, err)
	}

	// The same request again changes nothing.
	box.commands = nil
	if _, err := box.host.Sync(context.Background(), request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900", "drive-20261221-1000"}},
		Volume{Pool: "default", Volume: "ye-shared-media", Snapshots: []string{"drive-20261221-1000"}},
	)); err != nil || len(box.commands) != 0 {
		t.Fatalf("again: %v %v", box.commands, err)
	}
}

// What the request no longer names is let go and its folders removed: a volume left out, a snapshot left out.
func TestSyncLetsGoOfWhatIsNotNamed(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900", "drive-20261221-1000")
	box.volume("ye-shared-media", shared("media"), "drive-20261221-1000")
	all := request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900", "drive-20261221-1000"}},
		Volume{Pool: "default", Volume: "ye-shared-media", Snapshots: []string{"drive-20261221-1000"}},
	)
	if _, err := box.host.Sync(context.Background(), all); err != nil {
		t.Fatal(err)
	}
	result, err := box.host.Sync(context.Background(), request(Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-1000"}}))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(box.mounted(), ","); got != "default/ye-home-ada/drive-20261221-1000" || len(result.Mounted) != 1 {
		t.Fatalf("mounted %s", got)
	}
	if _, err := os.Stat(filepath.Join(box.host.Root, "default", "ye-shared-media")); !os.IsNotExist(err) {
		t.Fatalf("the let-go volume's folder stays: %v", err)
	}
	if _, err := os.Stat(filepath.Join(box.host.Root, "default", "ye-home-ada", "drive-20261221-0900")); !os.IsNotExist(err) {
		t.Fatalf("the let-go snapshot's folder stays: %v", err)
	}
	// A snapshot that comes close to its expiry is let go on the next pass, so Incus can delete it.
	box.volume("ye-home-ada", home("ada"), "drive-20261221-1000~")
	if _, err := box.host.Sync(context.Background(), request(Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-1000"}})); err != nil {
		t.Fatal(err)
	}
	if len(box.mounted()) != 0 {
		t.Fatalf("mounted %v", box.mounted())
	}
}

// A volume the Control Panel could not read keeps its mounts, and the others still follow the request.
func TestSyncKeepsAnUnreadVolume(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900")
	box.volume("ye-home-bob", home("bob"), "drive-20261221-0900", "drive-20261221-1000")
	if _, err := box.host.Sync(context.Background(), request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900"}},
		Volume{Pool: "default", Volume: "ye-home-bob", Snapshots: []string{"drive-20261221-0900"}},
	)); err != nil {
		t.Fatal(err)
	}
	result, err := box.host.Sync(context.Background(), request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{}, Keep: true},
		Volume{Pool: "default", Volume: "ye-home-bob", Snapshots: []string{"drive-20261221-1000"}},
	))
	if err != nil || len(result.Problems) != 0 {
		t.Fatalf("%v %v", err, result.Problems)
	}
	if got := strings.Join(box.mounted(), ","); got != "default/ye-home-ada/drive-20261221-0900,default/ye-home-bob/drive-20261221-1000" {
		t.Fatalf("mounted %s", got)
	}
}

// A busy mount is let go lazily; one that can't be let go at all is a problem and stays in the answer.
func TestSyncLazyAndFailedUnmounts(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900")
	box.volume("ye-home-bob", home("bob"), "drive-20261221-0900")
	if _, err := box.host.Sync(context.Background(), request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900"}},
		Volume{Pool: "default", Volume: "ye-home-bob", Snapshots: []string{"drive-20261221-0900"}},
	)); err != nil {
		t.Fatal(err)
	}
	ada := filepath.Join(box.host.Root, "default", "ye-home-ada", "drive-20261221-0900")
	bob := filepath.Join(box.host.Root, "default", "ye-home-bob", "drive-20261221-0900")
	box.failing["umount "+ada] = true // busy: the lazy one works
	box.failing["umount "+bob] = true
	box.failing["umount -l "+bob] = true
	result, err := box.host.Sync(context.Background(), request())
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(box.mounted(), ","); got != "default/ye-home-bob/drive-20261221-0900" || len(result.Problems) != 1 || len(result.Mounted) != 1 {
		t.Fatalf("mounted %s, problems %v", got, result.Problems)
	}
}

// Volumes Incus doesn't have as a Home or shared folder (another kind, another person's name, missing, a pool not on
// ZFS) mount nothing and say why; a volume whose snapshots can't be read keeps its mounts.
func TestSyncChecksTheVolumes(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900")
	box.volume("ye-home-eve", home("mallory"), "drive-20261221-0900")
	box.volume("ye-shared-media", map[string]string{"user.youeye.kind": "app"}, "drive-20261221-0900")
	box.answers["/1.0/storage-pools/fast"] = `{"driver":"btrfs","config":{}}`
	wantAda := Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900"}}
	result, err := box.host.Sync(context.Background(), request(
		wantAda,
		Volume{Pool: "default", Volume: "ye-home-eve", Snapshots: []string{"drive-20261221-0900"}},
		Volume{Pool: "default", Volume: "ye-shared-media", Snapshots: []string{"drive-20261221-0900"}},
		Volume{Pool: "default", Volume: "ye-shared-gone", Snapshots: []string{"drive-20261221-0900"}},
		Volume{Pool: "fast", Volume: "ye-shared-fast", Snapshots: []string{"drive-20261221-0900"}},
	))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(box.mounted(), ","); got != "default/ye-home-ada/drive-20261221-0900" || len(result.Problems) != 4 {
		t.Fatalf("mounted %s problems %v", got, result.Problems)
	}
	box.answers["/1.0/storage-pools/default/volumes/custom/ye-home-ada/snapshots?recursion=1"] = "error"
	result, err = box.host.Sync(context.Background(), request(wantAda))
	if err != nil || len(box.mounted()) != 1 || len(result.Problems) != 1 {
		t.Fatalf("mounted %v problems %v %v", box.mounted(), result.Problems, err)
	}
	// Nor does one Incus can't answer about now, or whose pool it can't.
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900")
	box.answers["/1.0/storage-pools/default/volumes/custom/ye-home-ada"] = "error"
	if result, err = box.host.Sync(context.Background(), request(wantAda)); err != nil || len(box.mounted()) != 1 || len(result.Problems) != 1 {
		t.Fatalf("volume unread: mounted %v problems %v %v", box.mounted(), result.Problems, err)
	}
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900")
	box.answers["/1.0/storage-pools/default"] = "error"
	if result, err = box.host.Sync(context.Background(), request(wantAda)); err != nil || len(box.mounted()) != 1 || len(result.Problems) != 1 {
		t.Fatalf("pool unread: mounted %v problems %v %v", box.mounted(), result.Problems, err)
	}
}

// A request cut off while a snapshot is being mounted never leaves its plain mount behind (it would keep the snapshot
// busy until a reboot); one left by an older Spine is let go at the next Sync.
func TestSyncNeverLeavesARawMount(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900", "drive-20261221-1000")
	ctx, cancel := context.WithCancel(context.Background())
	box.onRun = func(line string) {
		if strings.HasPrefix(line, "mount --bind") {
			cancel()
		}
	}
	_, _ = box.host.Sync(ctx, request(Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900"}}))
	box.onRun = nil
	for _, m := range box.mounts {
		if strings.Contains(m, box.host.RawRoot) {
			t.Fatalf("a plain mount stayed: %s", m)
		}
	}
	left := filepath.Join(box.host.RawRoot, "0123456789ab")
	_ = os.MkdirAll(left, 0o700)
	box.mounts = append(box.mounts, "900 30 0:99 / "+left+" ro - zfs default/incus/custom/default_ye-home-ada@snapshot-drive-20261221-1000 ro")
	if _, err := box.host.Sync(context.Background(), request()); err != nil {
		t.Fatal(err)
	}
	if len(box.mounts) != 0 {
		t.Fatalf("mounts left: %v", box.mounts)
	}
	if _, err := os.Stat(left); !os.IsNotExist(err) {
		t.Fatalf("the left folder stays: %v", err)
	}
}

// youeye-drive made again with another id map: every mount is made again with the new one.
func TestSyncRemountsForANewIDMap(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900")
	want := request(Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900"}})
	if _, err := box.host.Sync(context.Background(), want); err != nil {
		t.Fatal(err)
	}
	box.answers["/1.0/instances/youeye-drive"] = `{"config":{"volatile.idmap.current":` +
		quote(`[{"Isuid":true,"Isgid":true,"Hostid":2000000,"Nsid":0,"Maprange":1000000000}]`) + `}}`
	box.commands = nil
	if _, err := box.host.Sync(context.Background(), want); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(box.commands, "\n")
	if !strings.Contains(joined, "umount "+filepath.Join(box.host.Root, "default/ye-home-ada/drive-20261221-0900")) ||
		!strings.Contains(joined, "X-mount.idmap=g:0:2000000:1000000000 u:0:2000000:1000000000") || len(box.mounted()) != 1 {
		t.Fatalf("commands:\n%s", joined)
	}
	// One that can't go yet is tried again at the next Sync.
	box.answers["/1.0/instances/youeye-drive"] = strings.ReplaceAll(box.answers["/1.0/instances/youeye-drive"], "2000000", "3000000")
	path := filepath.Join(box.host.Root, "default/ye-home-ada/drive-20261221-0900")
	box.failing["umount "+path], box.failing["umount -l "+path] = true, true
	if result, err := box.host.Sync(context.Background(), want); err != nil || len(result.Problems) == 0 {
		t.Fatalf("a mount that can't go: %v %v", err, result.Problems)
	}
	delete(box.failing, "umount "+path)
	box.commands = nil
	if _, err := box.host.Sync(context.Background(), want); err != nil || !strings.Contains(strings.Join(box.commands, "\n"), "g:0:3000000:") {
		t.Fatalf("the next sync: %v %v", err, box.commands)
	}
	// Without youeye-drive nothing is changed.
	delete(box.answers, "/1.0/instances/youeye-drive")
	if _, err := box.host.Sync(context.Background(), want); err == nil || len(box.mounted()) != 1 {
		t.Fatalf("%v %v", err, box.mounted())
	}
}

// Root must be a folder, never a link someone put there.
func TestSyncRefusesALinkedRoot(t *testing.T) {
	box := newFakeBox(t)
	if err := os.Symlink(t.TempDir(), box.host.Root); err != nil {
		t.Fatal(err)
	}
	if _, err := box.host.Sync(context.Background(), request()); err == nil {
		t.Fatal("a linked root was taken")
	}
}

// Release lets go of one volume's mounts (or only the snapshots named) and leaves the rest; held, the volume is
// mounted by no Sync until done.
func TestReleaseAndHold(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900", "drive-20261221-1000")
	box.volume("ye-shared-media", shared("media"), "drive-20261221-1000")
	all := request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900", "drive-20261221-1000"}},
		Volume{Pool: "default", Volume: "ye-shared-media", Snapshots: []string{"drive-20261221-1000"}},
	)
	if _, err := box.host.Sync(context.Background(), all); err != nil {
		t.Fatal(err)
	}
	if _, err := box.host.Release(context.Background(), "default", "ye-home-ada", []string{"drive-20261221-0900"}); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(box.mounted(), ","); strings.Contains(got, "ada/drive-20261221-0900") || !strings.Contains(got, "ada/drive-20261221-1000") {
		t.Fatalf("mounted %s", got)
	}
	if _, err := box.host.Release(context.Background(), "default", "app-x", nil); err == nil {
		t.Fatal("released another volume")
	}

	done, err := box.host.ReleaseAndHold(context.Background(), "default", "ye-home-ada")
	if err != nil {
		t.Fatal(err)
	}
	result, err := box.host.Sync(context.Background(), all)
	if err != nil || strings.Join(box.mounted(), ",") != "default/ye-shared-media/drive-20261221-1000" || len(result.Problems) != 1 {
		t.Fatalf("held: %v %v %v", box.mounted(), result.Problems, err)
	}
	done()
	done()
	if _, err := box.host.Sync(context.Background(), all); err != nil || len(box.mounted()) != 3 {
		t.Fatalf("after done: %v %v", box.mounted(), err)
	}

	// A release that can't let go holds nothing.
	ada := filepath.Join(box.host.Root, "default", "ye-home-ada", "drive-20261221-1000")
	box.failing["umount "+ada] = true
	box.failing["umount -l "+ada] = true
	if _, err := box.host.ReleaseAndHold(context.Background(), "default", "ye-home-ada"); err == nil {
		t.Fatal("a failed release was taken")
	}
	if isHeld("default", "ye-home-ada") {
		t.Fatal("a failed release holds the volume")
	}
}

func TestParseSnapshotUse(t *testing.T) {
	out := "default/incus/custom\t0\n" +
		"default/incus/custom/default_ye-home-ada\t1048576\n" +
		"default/incus/custom/default_ye-shared-media\t0\n" +
		"default/incus/custom/other_thing\t5\n"
	got, err := parseSnapshotUse(out, "default/incus/custom/", "default")
	if err != nil || len(got) != 2 || got[0].Volume != "ye-home-ada" || got[0].SnapshotBytes != 1048576 || got[1].SnapshotBytes != 0 {
		t.Fatalf("%+v %v", got, err)
	}
	if _, err := parseSnapshotUse("default/incus/custom/default_x\t-\n", "default/incus/custom/", "default"); err == nil {
		t.Fatal("a bad number was taken")
	}
}

func snapshotUseBox(t *testing.T) (*fakeBox, ZFSList) {
	box := newFakeBox(t)
	box.answers["/1.0/storage-pools"] = `["/1.0/storage-pools/default","/1.0/storage-pools/fast","/1.0/storage-pools/usb"]`
	box.answers["/1.0/storage-pools/fast"] = `{"driver":"btrfs","config":{}}`
	box.answers["/1.0/storage-pools/usb"] = `{"driver":"zfs","config":{"source":"usb"}}`
	list := func(_ context.Context, dataset string) (string, error) {
		switch dataset {
		case "default/incus/custom":
			return "default/incus/custom\t0\ndefault/incus/custom/default_ye-home-ada\t1048576\ndefault/incus/custom/default_ye-shared-media\t52428800\n", nil
		case "usb/custom":
			return "usb/custom\t0\nusb/custom/default_ye-shared-films\t4096\n", nil
		}
		return "", fmt.Errorf("zfs list %s: no such dataset", dataset)
	}
	return box, list
}

func TestReadSnapshotUse(t *testing.T) {
	box, list := snapshotUseBox(t)
	use := box.host.ReadSnapshotUse(context.Background(), list)
	if len(use.Volumes) != 3 || use.Volumes[2].Pool != "usb" || len(use.Problems) != 0 {
		t.Fatalf("%+v", use)
	}
	failing := func(context.Context, string) (string, error) { return "", errors.New("zfs: refused") }
	if use := box.host.ReadSnapshotUse(context.Background(), failing); len(use.Volumes) != 0 || len(use.Problems) != 2 {
		t.Fatalf("%+v", use)
	}
}

// The Control Panel reads these shapes (contracts/spine-cp/drive-versions.json and snapshot-use.json); regenerate
// with YOUEYE_UPDATE_CONTRACTS=1 and run the CP's Drive versions spec.
func TestContracts(t *testing.T) {
	box := newFakeBox(t)
	box.volume("ye-home-ada", home("ada"), "drive-20261221-0900", "drive-20261221-1000")
	box.volume("ye-shared-media", shared("media"), "drive-20261221-1000")
	result, err := box.host.Sync(context.Background(), request(
		Volume{Pool: "default", Volume: "ye-home-ada", Snapshots: []string{"drive-20261221-0900", "drive-20261221-1000"}},
		Volume{Pool: "default", Volume: "ye-shared-media", Snapshots: []string{"drive-20261221-1000"}},
	))
	if err != nil {
		t.Fatal(err)
	}
	result.Root = "/var/lib/youeye/drive-versions"
	useBox, list := snapshotUseBox(t)
	for name, value := range map[string]any{"drive-versions.json": result, "snapshot-use.json": useBox.host.ReadSnapshotUse(context.Background(), list)} {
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
			t.Fatalf("%s changed; regenerate with YOUEYE_UPDATE_CONTRACTS=1 and run the CP's Drive versions spec\nwant:\n%s\ngot:\n%s", name, want, got)
		}
	}
}
