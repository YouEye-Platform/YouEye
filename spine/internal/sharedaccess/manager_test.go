package sharedaccess

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type fakeBox struct {
	driver  string
	volumes map[string]string // volume → its config as JSON
	mounted []string
	// appStopped: the app that uses each folder (app-a) is stopped.
	appStopped atomic.Bool
}

func (b *fakeBox) host(t *testing.T) Host {
	return Host{
		StateDir:  filepath.Join(t.TempDir(), "state"),
		PoolsRoot: t.TempDir(),
		Query: func(ctx context.Context, path string) ([]byte, error) {
			if path == "/1.0/storage-pools/default" {
				return []byte(fmt.Sprintf(`{"name":"default","driver":%q}`, b.driver)), nil
			}
			if volume, ok := strings.CutPrefix(path, "/1.0/storage-pools/default/volumes/custom/"); ok {
				if config, ok := b.volumes[volume]; ok {
					return []byte(fmt.Sprintf(`{"name":%q,"config":%s,"created_at":"2026-12-01T10:00:00Z","used_by":["/1.0/instances/app-a"]}`, volume, config)), nil
				}
				return nil, errors.New("incus query: Error: Storage volume not found")
			}
			if path == "/1.0/instances/app-a/state" {
				return []byte(fmt.Sprintf(`{"status":%q}`, map[bool]string{true: "Stopped", false: "Running"}[b.appStopped.Load()])), nil
			}
			return nil, errors.New("incus query: Error: not found")
		},
		MountInfo: func() ([]byte, error) {
			lines := []string{"22 1 0:21 / /proc rw - proc proc rw"}
			for _, point := range b.mounted {
				lines = append(lines, "90 30 0:55 / "+strings.ReplaceAll(point, " ", `\040`)+" rw,noatime - zfs default/incus/custom/x rw,xattr,posixacl")
			}
			return []byte(strings.Join(lines, "\n") + "\n"), nil
		},
	}
}

const mediaConfig = `{"user.youeye.kind":"shared","user.youeye.storage_group":"media"}`

// waitFor polls the manager until the folder's pass is in state (a few seconds at most).
func waitFor(t *testing.T, m *Manager, volume, state string) Status {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		status, err := m.Status("default", volume)
		if err != nil {
			t.Fatal(err)
		}
		if status.State == state {
			return status
		}
		if time.Now().After(deadline) {
			t.Fatalf("state %q, want %q", status.State, state)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestStartRefusesWhatIsNotASharedFolder(t *testing.T) {
	box := &fakeBox{driver: "zfs", volumes: map[string]string{
		"ye-shared-media": mediaConfig,
		"ye-shared-fake":  `{"user.youeye.kind":"app","user.youeye.storage_group":"fake"}`,
	}}
	m := NewManager(box.host(t))
	for _, request := range [][2]string{
		{"default", "ye-memos-main-data"}, {"default", "../x"}, {"../etc", "ye-shared-media"}, {"default", "ye-shared-Media"},
		{"default", "ye-shared-fake"}, {"default", "ye-shared-gone"},
	} {
		_, err := m.Start(context.Background(), request[0], request[1], false)
		var refused *RequestError
		if !errors.As(err, &refused) {
			t.Fatalf("Start(%v): %v, want a refusal", request, err)
		}
	}
}

func TestStartWaitsWhileNoAppMountsTheFolder(t *testing.T) {
	box := &fakeBox{driver: "zfs", volumes: map[string]string{"ye-shared-media": mediaConfig}}
	host := box.host(t)
	m := NewManager(host)
	walked := make(chan string, 4)
	m.walk = func(ctx context.Context, root string, remove bool, c *counts) error {
		c.seen.Add(3)
		c.changed.Add(2)
		walked <- root
		return nil
	}
	if status, _ := m.Status("default", "ye-shared-media"); status.State != StateNone {
		t.Fatalf("before: %+v", status)
	}
	status, err := m.Start(context.Background(), "default", "ye-shared-media", false)
	if err != nil || status.State != StateWaiting {
		t.Fatalf("not mounted: %+v %v", status, err)
	}
	// An app on it starts: Incus mounts the folder.
	root := filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-media")
	box.mounted = []string{root}
	status, err = m.Start(context.Background(), "default", "ye-shared-media", false)
	if err != nil || (status.State != StateRunning && status.State != StateDone) {
		t.Fatalf("mounted: %+v %v", status, err)
	}
	if got := <-walked; got != root {
		t.Fatalf("walked %s, want %s", got, root)
	}
	done := waitFor(t, m, "ye-shared-media", StateDone)
	if done.Files != 3 || done.Changed != 2 || done.Errors != 0 || done.Ended == "" || done.VolumeCreated != "2026-12-01T10:00:00Z" {
		t.Fatalf("done: %+v", done)
	}
	// Kept on disk for the next Spine.
	again := NewManager(host)
	if kept, _ := again.Status("default", "ye-shared-media"); kept.State != StateDone || kept.Files != 3 {
		t.Fatalf("kept: %+v", kept)
	}
}

func TestPassErrorsMakeItFailed(t *testing.T) {
	box := &fakeBox{driver: "dir", volumes: map[string]string{"ye-shared-media": mediaConfig}}
	host := box.host(t)
	if err := os.MkdirAll(filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-media"), 0o755); err != nil {
		t.Fatal(err)
	}
	m := NewManager(host)
	m.walk = func(ctx context.Context, root string, remove bool, c *counts) error {
		c.seen.Add(2)
		c.fail("./a", errors.New("operation not permitted"))
		return nil
	}
	if _, err := m.Start(context.Background(), "default", "ye-shared-media", false); err != nil {
		t.Fatal(err)
	}
	status := waitFor(t, m, "ye-shared-media", StateFailed)
	if status.Errors != 1 || !strings.Contains(status.Error, "./a: operation not permitted") {
		t.Fatalf("%+v", status)
	}
}

func TestRemoveStopsARunningPassAndResumeStartsOver(t *testing.T) {
	box := &fakeBox{driver: "dir", volumes: map[string]string{"ye-shared-media": mediaConfig}}
	host := box.host(t)
	if err := os.MkdirAll(filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-media"), 0o755); err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	started := make(chan bool, 4)
	walkFn := func(ctx context.Context, root string, remove bool, c *counts) error {
		started <- remove
		if remove {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
			return nil
		}
	}
	m := NewManager(host)
	m.walk = walkFn
	if _, err := m.Start(context.Background(), "default", "ye-shared-media", false); err != nil {
		t.Fatal(err)
	}
	if remove := <-started; remove {
		t.Fatal("the first pass was a remove")
	}
	// The same pass asked again goes on.
	if status, _ := m.Start(context.Background(), "default", "ye-shared-media", false); status.State != StateRunning {
		t.Fatalf("again: %+v", status)
	}
	// A Spine that stops now leaves it running on disk; the next one starts it over.
	next := NewManager(host)
	next.walk = walkFn
	if kept, _ := next.Status("default", "ye-shared-media"); kept.State != StateRunning {
		t.Fatalf("kept: %+v", kept)
	}
	next.Resume(context.Background())
	if remove := <-started; remove {
		t.Fatal("the resumed pass was a remove")
	}
	// A restore swaps the volume: the pass stops and nothing of it is kept.
	next.Forget("default", "ye-shared-media")
	if status, _ := next.Status("default", "ye-shared-media"); status.State != StateNone {
		t.Fatalf("forgotten: %+v", status)
	}
	// --remove stops the running pass and takes access off.
	if _, err := m.Start(context.Background(), "default", "ye-shared-media", true); err != nil {
		t.Fatal(err)
	}
	if remove := <-started; !remove {
		t.Fatal("the remove did not run")
	}
	status := waitFor(t, m, "ye-shared-media", StateDone)
	if !status.Remove {
		t.Fatalf("%+v", status)
	}
	close(release)
}

func TestPassStopsWhenNoAppUsesTheFolder(t *testing.T) {
	box := &fakeBox{driver: "zfs", volumes: map[string]string{"ye-shared-media": mediaConfig}}
	host := box.host(t)
	box.mounted = []string{filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-media")}
	m := NewManager(host)
	m.watchEvery = 10 * time.Millisecond
	m.walk = func(ctx context.Context, root string, remove bool, c *counts) error {
		<-ctx.Done()
		return ctx.Err()
	}
	if _, err := m.Start(context.Background(), "default", "ye-shared-media", false); err != nil {
		t.Fatal(err)
	}
	// While the app runs, the pass goes on.
	time.Sleep(50 * time.Millisecond)
	if status, _ := m.Status("default", "ye-shared-media"); status.State != StateRunning {
		t.Fatalf("app running: %+v", status)
	}
	// The app stops: the pass lets go of the folder (Incus unmounts it) and waits for an app to run again.
	box.appStopped.Store(true)
	status := waitFor(t, m, "ye-shared-media", StateWaiting)
	if status.Error != "" || status.Ended == "" {
		t.Fatalf("%+v", status)
	}
}

func TestStartsOfBothKindsAtOnceLeaveOnePass(t *testing.T) {
	box := &fakeBox{driver: "dir", volumes: map[string]string{"ye-shared-media": mediaConfig}}
	host := box.host(t)
	if err := os.MkdirAll(filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-media"), 0o755); err != nil {
		t.Fatal(err)
	}
	var adds, removes atomic.Int32
	release := make(chan struct{})
	m := NewManager(host)
	m.walk = func(ctx context.Context, root string, remove bool, c *counts) error {
		if remove {
			removes.Add(1)
		} else {
			adds.Add(1)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
			return nil
		}
	}
	if _, err := m.Start(context.Background(), "default", "ye-shared-media", false); err != nil {
		t.Fatal(err)
	}
	for wait := time.Now().Add(5 * time.Second); adds.Load() == 0 && time.Now().Before(wait); {
		time.Sleep(time.Millisecond)
	}
	// Several removes at once while the add runs: the add stops once, and one remove pass runs.
	done := make(chan struct{})
	for range 5 {
		go func() {
			defer func() { done <- struct{}{} }()
			if _, err := m.Start(context.Background(), "default", "ye-shared-media", true); err != nil {
				t.Error(err)
			}
		}()
	}
	for range 5 {
		<-done
	}
	deadline := time.Now().Add(5 * time.Second)
	for removes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	m.mu.Lock()
	jobs := len(m.jobs)
	m.mu.Unlock()
	if jobs != 1 || removes.Load() != 1 {
		t.Fatalf("jobs %d, remove passes %d", jobs, removes.Load())
	}
	close(release)
	if status := waitFor(t, m, "ye-shared-media", StateDone); !status.Remove {
		t.Fatalf("%+v", status)
	}
	// No other remove pass was left to run after it.
	time.Sleep(200 * time.Millisecond)
	if removes.Load() != 1 || adds.Load() != 1 {
		t.Fatalf("add passes %d, remove passes %d", adds.Load(), removes.Load())
	}
}
