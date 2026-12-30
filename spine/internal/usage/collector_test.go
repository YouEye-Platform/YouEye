package usage

import (
	"context"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// counted runs a minute's tick and waits for the count it may start.
func counted(t *testing.T, b *box, c *Collector, asked *atomic.Int32, wantCount bool) {
	t.Helper()
	before := asked.Load()
	b.now = b.now.Add(time.Minute)
	c.Tick(context.Background())
	for i := 0; ; i++ {
		c.storageMu.Lock()
		done := !c.counting && asked.Load() > before
		c.storageMu.Unlock()
		if done || (!wantCount && i > 20) {
			break
		}
		if i > 1000 {
			t.Fatal("no count was made")
		}
		time.Sleep(5 * time.Millisecond)
	}
	// AddStorage comes just after the count is taken over.
	time.Sleep(20 * time.Millisecond)
	if made := asked.Load() > before; made != wantCount {
		t.Fatalf("counted at %s: %v, not %v", b.now.Format("15:04"), made, wantCount)
	}
}

func databaseSteps(c *Collector, name string) (steps, without int) {
	h := c.History("day").History
	known := map[int]bool{}
	for _, d := range h.Storage.Databases {
		for i, v := range d.Bytes {
			if d.Name == name && v != nil {
				known[i] = true
			}
		}
	}
	for _, p := range h.Storage.Pools {
		for i, v := range p.Used {
			if v != nil {
				steps++
				if !known[i] {
					without++
				}
			}
		}
	}
	return steps, without
}

// The box starts, Spine counts, PostgreSQL is not up yet: the databases are there a minute later, not in an hour, and
// the history has no step without them.
func TestDatabasesThatAnswerLaterAreCountedSoon(t *testing.T) {
	b := newBox(t)
	source := recordedSource(t)
	var asked atomic.Int32
	var down atomic.Bool
	answer := source.Databases
	source.Databases = func(ctx context.Context) (map[string]uint64, error) {
		asked.Add(1)
		if down.Load() {
			return nil, errors.New("connection refused")
		}
		return answer(ctx)
	}
	c := NewCollector(b.kernel, source, filepath.Join(b.root, "usage"), t.Logf)
	down.Store(true)
	counted(t, b, c, &asked, true)
	if r := c.report(); r.Storage == nil || len(r.Storage.Pools) == 0 || len(r.Storage.Databases) != 0 {
		t.Fatalf("what is known is shown meanwhile: %+v", r.Storage)
	}
	if steps, _ := databaseSteps(c, "notes"); steps != 0 {
		t.Errorf("%d steps without the databases", steps)
	}
	down.Store(false)
	counted(t, b, c, &asked, true)
	if r := c.report(); len(r.Storage.Databases) == 0 || len(r.Storage.Problems) != 0 {
		t.Errorf("after the second minute: %+v", r.Storage)
	}
	counted(t, b, c, &asked, false) // and then once an hour again

	// An hour later it is down for a moment: the last whole count stays until it answers.
	b.now = b.now.Add(time.Hour)
	down.Store(true)
	counted(t, b, c, &asked, true)
	if r := c.report(); len(r.Storage.Databases) == 0 {
		t.Error("the databases went away while it was asked again")
	}
	down.Store(false)
	counted(t, b, c, &asked, true)
	if steps, without := databaseSteps(c, "notes"); steps == 0 || without != 0 {
		t.Errorf("%d of %d steps have no databases", without, steps)
	}
	counted(t, b, c, &asked, false)
}

// A PostgreSQL that stays down: after some minutes the rest is counted without it, once an hour as ever.
func TestDatabasesThatNeverAnswerDoNotStopTheCounting(t *testing.T) {
	b := newBox(t)
	source := recordedSource(t)
	var asked atomic.Int32
	source.Databases = func(context.Context) (map[string]uint64, error) {
		asked.Add(1)
		return nil, errors.New("connection refused")
	}
	c := NewCollector(b.kernel, source, filepath.Join(b.root, "usage"), t.Logf)
	for range databaseTries {
		counted(t, b, c, &asked, true)
	}
	if steps, without := databaseSteps(c, "notes"); steps == 0 || without != steps {
		t.Errorf("%d steps, %d without databases", steps, without)
	}
	if r := c.report(); r.Storage == nil || len(r.Storage.Problems) != 1 {
		t.Errorf("%+v", r.Storage)
	}
	counted(t, b, c, &asked, false)

	// The next hour gives it as many tries again.
	b.now = b.now.Add(time.Hour)
	for range databaseTries {
		counted(t, b, c, &asked, true)
	}
	counted(t, b, c, &asked, false)
}

// The newest step of the history is the count shown now, kept copies apart in both.
func TestTheHistoryEndsWithWhatIsShownNow(t *testing.T) {
	b := newBox(t)
	var asked atomic.Int32
	source := contractSource()
	answer := source.Databases
	source.Databases = func(ctx context.Context) (map[string]uint64, error) { asked.Add(1); return answer(ctx) }
	c := NewCollector(b.kernel, source, filepath.Join(b.root, "usage"), t.Logf)
	counted(t, b, c, &asked, true)
	now, past := c.report().Storage, c.History("day").History.Storage
	near := func(what string, steps []*uint64, bytes uint64) {
		t.Helper()
		last := steps[len(steps)-1]
		if last == nil || max(*last, bytes)-min(*last, bytes) > storageUnit {
			t.Errorf("%s: the history says %s, the count %d", what, num(last), bytes)
		}
	}
	copies := 0
	for _, one := range now.Containers {
		for _, h := range past.Containers {
			if h.Name == one.Name && h.Project == one.Project {
				near(one.Name, h.Bytes, one.Bytes)
				near(one.Name+"'s copies", h.Snapshots, one.SnapshotBytes)
			}
		}
	}
	for _, one := range now.Volumes {
		for _, h := range past.Volumes {
			if h.Name == one.Name && h.Project == one.Project && h.Pool == one.Pool {
				near(one.Name, h.Bytes, one.Bytes)
				near(one.Name+"'s copies", h.Snapshots, one.SnapshotBytes)
				if one.SnapshotBytes > storageUnit {
					copies++
				}
			}
		}
	}
	if len(past.Containers) != len(now.Containers) || len(past.Volumes) != len(now.Volumes) || copies == 0 {
		t.Errorf("%d and %d containers, %d and %d volumes, %d with copies", len(past.Containers), len(now.Containers), len(past.Volumes), len(now.Volumes), copies)
	}
}
