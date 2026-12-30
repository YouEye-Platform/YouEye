package usage

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var start = time.Date(2027, 1, 30, 0, 0, 0, 0, time.UTC)

func TestMain(m *testing.M) {
	syncFile = func(*os.File) error { return nil }
	os.Exit(m.Run())
}

func openTest(t *testing.T, dir string, now time.Time) (*Store, *[]string) {
	t.Helper()
	var warnings []string
	return OpenStore(dir, now, func(f string, a ...any) { warnings = append(warnings, fmt.Sprintf(f, a...)) }), &warnings
}

func minuteOf(containers int, cpu float64) []Sample {
	samples := []Sample{{CPU: ptr(cpu * float64(containers)), Memory: ptr(uint64(containers) << 30)}}
	for i := range containers {
		samples = append(samples, Sample{Key: Key{"default", fmt.Sprintf("app-%02d", i)}, CPU: ptr(cpu), Memory: ptr(uint64(1) << 30)})
	}
	return samples
}

// run adds a sample a minute from start on for so long.
func run(s *Store, from time.Time, length time.Duration, samples []Sample) time.Time {
	now := from
	for ; now.Before(from.Add(length)); now = now.Add(time.Minute) {
		s.Add(now, samples)
		s.FlushIfDue(now)
	}
	return now
}

func dirSize(t *testing.T, dir string) (size int64, names []string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		info, _ := e.Info()
		size += info.Size()
		names = append(names, e.Name())
	}
	return size, names
}

func count(names []string, prefix string) (n int) {
	for _, name := range names {
		if strings.HasPrefix(name, prefix) {
			n++
		}
	}
	return n
}

func filled[T any](values []*T) (n int) {
	for _, v := range values {
		if v != nil {
			n++
		}
	}
	return n
}

func TestAYearOf60ContainersStaysUnderTheCap(t *testing.T) {
	dir := t.TempDir()
	s, warnings := openTest(t, dir, start)
	samples := minuteOf(60, 0.5)
	storage := &Storage{Pools: []Pool{{Name: "default", UsedBytes: 300 << 30, ReservedBytes: 1 << 30, OtherBytes: 2 << 30}}, Databases: []StoredDatabase{{Name: "a", Bytes: 1 << 30}}}
	for i := range 60 {
		storage.Containers = append(storage.Containers, StoredContainer{Project: "default", Name: fmt.Sprintf("app-%02d", i), Bytes: 1 << 30})
		storage.Volumes = append(storage.Volumes, StoredVolume{Project: "default", Pool: "default", Name: fmt.Sprintf("app-%02d-data", i), Bytes: 2 << 30, SnapshotBytes: 1 << 30})
	}
	// A full year. Minutes are kept for two days only, so until then every tenth is enough.
	now, end := start, start.AddDate(1, 0, 20)
	var largest int64
	for now.Before(end) {
		step := 10 * time.Minute
		if end.Sub(now) < 50*time.Hour {
			step = time.Minute
		}
		s.Add(now, samples)
		if now.Minute() == 0 {
			s.AddStorage(now, storage)
		}
		if now.Hour() == 0 && now.Minute() == 0 { // (once in five minutes on a box: the files are the same)
			s.Flush(now)
			size, _ := dirSize(t, dir)
			largest = max(largest, size)
		}
		now = now.Add(step)
	}
	s.Flush(now)
	size, names := dirSize(t, dir)
	largest = max(largest, size)
	t.Logf("a year of 60 containers: %.1f MB in %d files", float64(size)/(1<<20), len(names))
	if largest > capBytes || size < 20<<20 {
		t.Errorf("%d bytes at most, %d at the end", largest, size)
	}
	if count(names, "minute-") != 3 || count(names, "ten-") > 33 || count(names, "hour-") > 14 || count(names, "storage-") > 14 {
		t.Errorf("old files stayed: %v", names)
	}
	for name, steps := range map[string]int{"day": 288, "month": 248, "year": 366} {
		h := s.History(name, now.Add(-time.Minute))
		if len(h.Containers) != 60 || len(h.Box.CPU) != steps || filled(h.Box.CPU) != steps || filled(h.Containers[7].Memory) != steps {
			t.Errorf("%s: %d containers, %d steps, %d filled", name, len(h.Containers), len(h.Box.CPU), filled(h.Box.CPU))
		}
		if len(h.Storage.Volumes) != 60 || *h.Storage.Volumes[3].Bytes[len(h.Storage.Volumes[3].Bytes)-1] != 2<<30 || *h.Storage.Pools[0].Used[5] != 300<<30 {
			t.Errorf("%s: storage %+v", name, h.Storage.Volumes[3])
		}
		want(t, name+" average", h.Containers[7].CPUAverage, "0.5")
		want(t, name+" box", h.Box.CPUAverage, "30")
	}
	if len(*warnings) != 0 {
		t.Error(*warnings)
	}
}

func TestTheCapTakesTheOldestFineFilesFirst(t *testing.T) {
	dir := t.TempDir()
	s, _ := openTest(t, dir, start)
	s.Add(start, minuteOf(1, 1))
	s.Flush(start)
	big := func(l level, day int, mb int64) string {
		name := l.file(start.AddDate(0, 0, day).Unix())
		if err := appendRecords(filepath.Join(dir, name), l.size, make([]byte, l.size)); err != nil {
			t.Fatal(err)
		}
		if err := os.Truncate(filepath.Join(dir, name), headerSize+mb<<20/int64(l.size)*int64(l.size)); err != nil {
			t.Fatal(err)
		}
		return name
	}
	old, older, ten, hour := big(minuteLevel, -1, 12), big(minuteLevel, -2, 12), big(tenLevel, -5, 25), big(hourLevel, -40, 20)
	s.prune(start)
	_, names := dirSize(t, dir)
	left := strings.Join(names, " ")
	if strings.Contains(left, older) || !strings.Contains(left, ten) || !strings.Contains(left, hour) {
		t.Errorf("left %v", names)
	}
	_ = old
	if s.size > capBytes {
		t.Errorf("%d bytes", s.size)
	}
}

func TestAveragesHighestAndWhatRanHalfTheTime(t *testing.T) {
	s, _ := openTest(t, t.TempDir(), start)
	for i := range 21 {
		cpu := 10.0
		if i == 3 {
			cpu = 70
		}
		samples := []Sample{{CPU: ptr(80.0), Memory: ptr(uint64(4 << 20))}, {Key: Key{"default", "a"}, CPU: ptr(cpu), Memory: ptr(uint64(1 << 20)), GPU: ptr(5.0)}}
		if i < 5 {
			samples = append(samples, Sample{Key: Key{"default", "half"}, CPU: ptr(20.0), Memory: ptr(uint64(2 << 20))})
		}
		s.Add(start.Add(time.Duration(i)*time.Minute), samples)
	}
	h := s.History("month", start.Add(20*time.Minute))
	last := len(h.Box.CPU) - 1
	a, half := h.Containers[0], h.Containers[1]
	want(t, "average", a.CPU[last], "13")
	want(t, "highest", a.CPUMax[last], "70")
	want(t, "gpu", a.GPU[last], "5")
	want(t, "half the first ten minutes, not in the second", half.CPU[last], "5")
	want(t, "half memory", half.Memory[last], fmt.Sprint((2<<20)/4))
	if half.GPU != nil || h.Box.GPU != nil {
		t.Error("a GPU appeared")
	}
	day := s.History("day", start.Add(20*time.Minute))
	last = len(day.Box.CPU) - 1
	want(t, "stopped now", day.Containers[1].CPU[last], "null")
}

func TestARestartKeepsTheOpenHour(t *testing.T) {
	dir := t.TempDir()
	s, _ := openTest(t, dir, start)
	now := run(s, start, 35*time.Minute, minuteOf(1, 4))
	s.Flush(now)
	s, _ = openTest(t, dir, now)
	now = run(s, now, 40*time.Minute, minuteOf(1, 4))
	h := s.History("year", now)
	want(t, "the hour", h.Containers[0].CPU[365], "4")
	if s.hour != start.Add(time.Hour).Unix() {
		t.Error("the hour did not close")
	}
	for _, r := range s.recent {
		if int64(r.t) < s.hour {
			t.Fatal("a closed minute stayed in memory")
		}
	}
	ten := 0
	_, each := s.view(tenLevel, start.Unix(), now)
	each(func([]byte) { ten++ })
	if ten != 7*2 {
		t.Errorf("%d ten-minute records", ten)
	}
}

func TestAPowerCutLosesAtMostFiveMinutes(t *testing.T) {
	dir := t.TempDir()
	s, _ := openTest(t, dir, start)
	now := run(s, start, 3*time.Hour+4*time.Minute, minuteOf(3, 1))
	again, _ := openTest(t, dir, now) // the old one never wrote what it had
	at := start
	_, each := again.view(minuteLevel, start.Unix(), now)
	each(func(b []byte) { at = time.Unix(int64(parseRecord(b).t), 0) })
	if lost := now.Sub(at); lost > 6*time.Minute {
		t.Errorf("lost %s", lost)
	}
}

func TestAFileCutInTheMiddleOfARecord(t *testing.T) {
	for _, cut := range []int64{1, 7, 23} {
		dir := t.TempDir()
		s, _ := openTest(t, dir, start)
		now := run(s, start, 30*time.Minute, minuteOf(2, 1))
		s.Flush(now)
		path := filepath.Join(dir, minuteLevel.file(start.Unix()))
		info, _ := os.Stat(path)
		if err := os.Truncate(path, info.Size()-cut); err != nil {
			t.Fatal(err)
		}
		s, warnings := openTest(t, dir, now)
		now = run(s, now, 30*time.Minute, minuteOf(2, 1))
		s.Flush(now)
		n := 0
		_, each := s.view(minuteLevel, start.Unix(), now)
		each(func(b []byte) {
			n++
			if r := parseRecord(b); r.id < 1 || r.id > 3 || int64(r.t) < start.Unix() || int64(r.t) > now.Unix() {
				t.Fatalf("cut %d: nonsense %+v", cut, r)
			}
		})
		if n != 60*3-1 || len(*warnings) != 0 {
			t.Errorf("cut %d: %d records, %v", cut, n, *warnings)
		}
	}
	// Cut within the header, or not a usage file at all: it starts again.
	dir := t.TempDir()
	path := filepath.Join(dir, minuteLevel.file(start.Unix()))
	s, _ := openTest(t, dir, start)
	_ = os.WriteFile(path, []byte("YEUS"), 0o600)
	now := run(s, start, 10*time.Minute, minuteOf(1, 1))
	s.Flush(now)
	if h := s.History("day", now); filled(h.Box.CPU) == 0 {
		t.Error("nothing kept")
	}
}

func TestAClockSetBack(t *testing.T) {
	dir := t.TempDir()
	s, warnings := openTest(t, dir, start)
	ahead := start.AddDate(0, 5, 0)
	now := run(s, ahead, 2*time.Hour, minuteOf(1, 50))
	s.Flush(now)
	now = run(s, start, 2*time.Hour, minuteOf(1, 2)) // the clock was five months ahead
	h := s.History("day", now)
	want(t, "average without the future", h.Containers[0].CPUAverage, "2")
	s.Flush(now)
	s.prune(now)
	if _, names := dirSize(t, dir); count(names, "minute-") != 1 || count(names, "hour-") != 1 {
		t.Errorf("files of a time that hasn't come: %v", names)
	}
	if since := s.Since(); !since.Equal(start) {
		t.Errorf("since %s", since)
	}
	// Ten minutes back, as a time server does: every minute twice, the averages stay.
	now = run(s, now.Add(-10*time.Minute), 30*time.Minute, minuteOf(1, 2))
	want(t, "average", s.History("day", now).Containers[0].CPUAverage, "2")
	want(t, "box", s.History("month", now).Box.CPUAverage, "2")
	// Restarted with the clock behind the last record.
	s.Flush(now)
	s, _ = openTest(t, dir, now.Add(-90*time.Minute))
	run(s, now.Add(-90*time.Minute), 30*time.Minute, minuteOf(1, 2))
	if len(*warnings) != 0 {
		t.Error(*warnings)
	}
}

// A disk without room: writes fail, sampling goes on, and what was measured meanwhile is written when there is room.
func TestAFullDisk(t *testing.T) {
	dir := t.TempDir()
	s, warnings := openTest(t, dir, start)
	now := run(s, start, 10*time.Minute, minuteOf(2, 1))
	s.Flush(now)
	file := filepath.Join(dir, minuteLevel.file(start.Unix()))
	if err := os.Rename(file, file+".away"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/dev/full", file); err != nil {
		t.Skip(err)
	}
	now = run(s, now, time.Hour, minuteOf(2, 1))
	if len(*warnings) != 1 {
		t.Errorf("said %d times: %v", len(*warnings), *warnings)
	}
	h := s.History("day", now)
	if filled(h.Box.CPU) < 12 {
		t.Errorf("the hour is not in the answer: %d", filled(h.Box.CPU))
	}
	_ = os.Remove(file)
	_ = os.Rename(file+".away", file)
	now = run(s, now, 10*time.Minute, minuteOf(2, 1))
	s.Flush(now)
	n := 0
	_ = readFile(file, sampleSize, -1, func([]byte) { n++ })
	if n != 80*3 {
		t.Errorf("%d records on the disk", n)
	}
	// For ever: the memory stays bounded.
	s.pending["minute-20270130.bin"] = make([]byte, pendingCap+sampleSize)
	s.pending["hour-202701.bin"] = make([]byte, sampleSize)
	s.dropPending()
	if len(s.pending) != 1 {
		t.Error("the minutes did not go first")
	}
}

func TestNamesThatCannotBeRead(t *testing.T) {
	dir := t.TempDir()
	s, _ := openTest(t, dir, start)
	now := run(s, start, 10*time.Minute, minuteOf(2, 1))
	s.Flush(now)
	_ = os.WriteFile(filepath.Join(dir, "names.json"), []byte("{"), 0o600)
	s, warnings := openTest(t, dir, now)
	if len(*warnings) != 1 || len(s.History("day", now).Containers) != 0 {
		t.Errorf("%v", *warnings)
	}
	now = run(s, now, 10*time.Minute, minuteOf(2, 1))
	s.Flush(now)
	if s, warnings = openTest(t, dir, now); len(*warnings) != 0 || len(s.History("day", now).Containers) != 2 {
		t.Errorf("%v", *warnings)
	}
	if s, warnings = openTest(t, "/dev/null/usage", now); len(*warnings) == 0 {
		t.Error("a folder that can't be made was not said")
	}
	run(s, now, 10*time.Minute, minuteOf(2, 1))
}

func TestNumbersKeepTheirMeaning(t *testing.T) {
	dir := t.TempDir()
	s, _ := openTest(t, dir, start)
	s.Add(start, minuteOf(2, 1))
	s.Flush(start)
	s, _ = openTest(t, dir, start.Add(time.Minute))
	s.Add(start.Add(time.Minute), []Sample{{CPU: ptr(1.0)}, {Key: Key{"lab", "app-00"}, CPU: ptr(1.0)}})
	seen := map[uint32]subject{}
	for sub, e := range s.names {
		if other, twice := seen[e.ID]; twice {
			t.Errorf("%v and %v are both %d", sub, other, e.ID)
		}
		seen[e.ID] = sub
	}
	if len(seen) != 4 {
		t.Errorf("%v", seen)
	}
	// A year and more later the names of what is gone go too.
	later := start.AddDate(1, 3, 0)
	s.prune(later)
	if len(s.names) != 0 {
		t.Errorf("%v", s.names)
	}
}

func TestStorageHistoryStartsWithTheCountBefore(t *testing.T) {
	s, _ := openTest(t, t.TempDir(), start)
	at := start
	for i := range 30 {
		s.AddStorage(at, &Storage{Pools: []Pool{{Name: "default", UsedBytes: uint64(i+1) << 30}}})
		at = at.Add(time.Hour)
	}
	used := s.History("day", at.Add(-30*time.Minute)).Storage.Pools[0].Used
	if len(used) != 25 || used[0] == nil || used[24] == nil || *used[24]-*used[0] != 24<<30 {
		t.Errorf("%d: %s to %s", len(used), num(used[0]), num(used[24]))
	}
}

func TestReportJSON(t *testing.T) {
	data, err := json.Marshal(Report{Schema: Schema, Live: &Live{Containers: []Container{{Name: "a"}, {Name: "b", GPUPercent: OptionalPercent{Present: true}}}}})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if strings.Count(text, "gpu_percent") != 1 || !strings.Contains(text, `"gpu_percent":null`) || !strings.Contains(text, `"cpu_percent":null`) {
		t.Error(text)
	}
}

// A box that starts with a wrong clock (its battery is empty, no network yet) loses no history: nothing goes at the
// start, and what is really too old goes once the clock is right.
func TestAWrongClockAtTheStartTakesNothing(t *testing.T) {
	for _, off := range []time.Duration{400 * 24 * time.Hour, -400 * 24 * time.Hour} {
		dir := t.TempDir()
		s, _ := openTest(t, dir, start)
		now := run(s, start, 3*24*time.Hour, minuteOf(1, 2))
		s.Flush(now)
		_, before := dirSize(t, dir)
		s, _ = openTest(t, dir, now.Add(off))
		run(s, now.Add(off), 3*time.Minute, minuteOf(1, 2))
		s.Flush(now.Add(off + 3*time.Minute))
		_, names := dirSize(t, dir)
		for _, name := range before {
			if !strings.Contains(strings.Join(names, " "), name) {
				t.Errorf("clock off by %s: %s is gone", off, name)
			}
		}
		later := run(s, now.Add(5*time.Minute), 2*time.Hour, minuteOf(1, 2))
		s.Flush(later)
		if h := s.History("month", later); filled(h.Box.CPU) < 20 {
			t.Errorf("clock off by %s: %d steps of the three days are left", off, filled(h.Box.CPU))
		}
		if _, names := dirSize(t, dir); count(names, "minute-") > 4 {
			t.Errorf("clock off by %s, right again: %v", off, names)
		}
	}
}
