package usage

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Dir is where the history lies: on the data disk, never State, and in no backup.
const Dir = "/var/lib/youeye/usage"

const (
	sampleEvery  = time.Minute
	storageEvery = time.Hour
	// A live answer needs two readings: the one from the last answer when it is fresh, else one made just before.
	liveMaxGap = 30 * time.Second
	liveMinGap = time.Second
	liveWait   = 500 * time.Millisecond
	// PostgreSQL may start after Spine: so many counts, a minute apart, wait for its databases before one goes into the
	// history without them.
	databaseTries = 10
)

// Collector measures the box: once a minute for the history, and while somebody asks.
type Collector struct {
	kernel  *Kernel
	storage StorageSource
	dir     string
	warn    func(format string, args ...any)
	sleep   func(time.Duration)

	mu      sync.Mutex // one reading at a time
	minute  *reading
	live    *reading
	answer  *Live
	history *Store

	storageMu sync.Mutex
	count     *Storage
	countedAt time.Time
	counting  bool
	countWarn string
	// without: how many counts in a row had no databases.
	without int
}

// NewCollector opens the history in dir.
func NewCollector(kernel *Kernel, storage StorageSource, dir string, warn func(format string, args ...any)) *Collector {
	c := &Collector{kernel: kernel, storage: storage, dir: dir, warn: warn, sleep: time.Sleep, history: OpenStore(dir, kernel.Now(), warn)}
	c.loadCount()
	return c
}

// Run samples until ctx ends.
func (c *Collector) Run(ctx context.Context) {
	for {
		now := c.kernel.Now()
		timer := time.NewTimer(now.Truncate(sampleEvery).Add(sampleEvery).Sub(now))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		c.Tick(ctx)
	}
}

// Tick is one minute's work.
func (c *Collector) Tick(ctx context.Context) {
	now := c.kernel.Now()
	c.mu.Lock()
	r, err := c.kernel.read(ctx)
	var live *Live
	if err == nil {
		before := c.minute
		if before != nil && (r.at.Sub(before.at) <= 0 || r.at.Sub(before.at) > 5*sampleEvery) {
			before = nil // the box slept, or the reading failed for a while
		}
		live = between(before, r, c.kernel.Cores)
	}
	c.minute = r
	c.mu.Unlock()
	if live != nil {
		c.history.Add(now, samplesOf(live))
	}
	if due := now.Sub(c.lastCount()); due < 0 || due >= storageEvery-sampleEvery/2 { // a tick comes a moment early or late
		go c.countStorage(ctx, now) // a pool that doesn't answer must not hold up the samples
	}
	c.history.FlushIfDue(now)
}

func samplesOf(live *Live) []Sample {
	box := Sample{CPU: live.Box.CPUPercent, GPU: live.Box.GPUPercent, Memory: withSwap(live.Box.MemoryUsedBytes, live.Box.SwapUsedBytes)}
	samples := []Sample{box}
	for _, c := range live.Containers {
		samples = append(samples, Sample{Key: Key{c.Project, c.Name}, CPU: c.CPUPercent, GPU: c.GPUPercent.Value,
			Memory: withSwap(c.MemoryBytes, c.SwapBytes)})
	}
	return samples
}

func withSwap(memory, swap *uint64) *uint64 {
	if memory == nil || swap == nil {
		return memory
	}
	return ptr(*memory + *swap)
}

// Close writes what waits: Spine is about to stop.
func (c *Collector) Close() { c.history.Flush(c.kernel.Now()) }

func (c *Collector) lastCount() time.Time {
	c.storageMu.Lock()
	defer c.storageMu.Unlock()
	return c.countedAt
}

func (c *Collector) countStorage(ctx context.Context, now time.Time) {
	c.storageMu.Lock()
	if c.counting {
		c.storageMu.Unlock()
		return
	}
	c.counting = true
	c.storageMu.Unlock()
	count, err := c.storage.Count(ctx, now)
	problem := ""
	if err != nil {
		problem = err.Error()
	}
	c.storageMu.Lock()
	c.counting = false
	if problem != "" && problem != c.countWarn {
		c.warn("the storage count failed, trying again in a minute: %s", problem)
	}
	c.countWarn = problem
	whole := count != nil && !slices.Contains(count.Problems, databasesProblem)
	if count != nil && !whole {
		c.without++
	}
	again := count != nil && !whole && c.without < databaseTries
	if again && (c.count == nil || slices.Contains(c.count.Problems, databasesProblem)) {
		c.count = count // better than nothing; a whole count from before is better than this one
	}
	if count != nil && !again {
		c.count, c.countedAt, c.without = count, now, 0
	}
	c.storageMu.Unlock()
	if count == nil || again { // countedAt stays: the next minute counts again
		return
	}
	c.history.AddStorage(now, count)
}

func (c *Collector) loadCount() {
	data, err := os.ReadFile(filepath.Join(c.dir, countFile))
	if err != nil {
		return
	}
	var count Storage
	if json.Unmarshal(data, &count) != nil {
		return
	}
	at, err := time.Parse(time.RFC3339, count.CountedAt)
	if err != nil || at.After(c.kernel.Now()) {
		return
	}
	c.count, c.countedAt = &count, at
}

func (c *Collector) report() *Report {
	r := &Report{Schema: Schema, ReadAt: stamp(c.kernel.Now())}
	if since := c.history.Since(); !since.IsZero() {
		r.CountingSince = stamp(since)
	}
	c.storageMu.Lock()
	r.Storage = c.count
	c.storageMu.Unlock()
	return r
}

// Live is the box now. Several callers within a second get the same answer.
func (c *Collector) Live(ctx context.Context) (*Report, error) {
	live, err := c.sampleLive(ctx)
	if err != nil {
		return nil, err
	}
	r := c.report()
	r.Live = live
	return r, nil
}

func (c *Collector) sampleLive(ctx context.Context) (*Live, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.kernel.Now()
	before := c.live
	if before != nil {
		gap := now.Sub(before.at)
		if gap >= 0 && gap < liveMinGap && c.answer != nil {
			return c.answer, nil
		}
		if gap <= 0 || gap > liveMaxGap {
			before = nil
		}
	}
	if before == nil {
		first, err := c.kernel.read(ctx)
		if err != nil {
			return nil, err
		}
		before = first
		c.sleep(liveWait)
	}
	after, err := c.kernel.read(ctx)
	if err != nil {
		return nil, err
	}
	c.live, c.answer = after, between(before, after, c.kernel.Cores)
	return c.answer, nil
}

// History is one period: day, month or year.
func (c *Collector) History(name string) *Report {
	r := c.report()
	r.History = c.history.History(name, c.kernel.Now())
	return r
}

// Usage is Live, or with a period its history (api.UsageReader).
func (c *Collector) Usage(ctx context.Context, period string) (any, error) {
	if period == "" {
		return c.Live(ctx)
	}
	if !ValidRange(period) {
		return nil, fmt.Errorf("%q is no period", period)
	}
	return c.History(period), nil
}
