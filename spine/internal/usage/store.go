package usage

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// The history lies in Dir (on the data disk, never State): files of fixed-size records, one per day or month, deleted
// whole when they are too old.
//
//	minute-<day>.bin   every minute, 2 days
//	ten-<day>.bin      ten minutes, 31 days: average and highest
//	hour-<month>.bin   an hour, 366 days: average and highest
//	storage-<month>.bin  the hourly storage count, 366 days
//	names.json         which number in a record is which container, volume or database
//
// Records are appended once in five minutes, in one go. A power cut costs what was not written yet, and at most the
// tail of a file: a record cut in the middle is dropped at the next write.
const (
	flushEvery = 5 * time.Minute
	capBytes   = 64 << 20
	// pendingCap bounds what waits in memory while the disk refuses writes.
	pendingCap = 8 << 20

	headerSize  = 16
	sampleSize  = 24
	storageSize = 16
	storageUnit = 64 << 10 // storage records count in 64 KiB: 256 TB fit
)

// syncFile puts what was written on the disk (tests leave it out: they write for a year).
var syncFile = (*os.File).Sync

type level struct {
	name    string
	keep    time.Duration
	monthly bool
	size    int
	window  int64 // seconds each record stands for
}

var (
	minuteLevel  = level{name: "minute", keep: 48 * time.Hour, size: sampleSize, window: 60}
	tenLevel     = level{name: "ten", keep: 31 * 24 * time.Hour, size: sampleSize, window: 600}
	hourLevel    = level{name: "hour", keep: 366 * 24 * time.Hour, monthly: true, size: sampleSize, window: 3600}
	storageLevel = level{name: "storage", keep: 366 * 24 * time.Hour, monthly: true, size: storageSize, window: 3600}
	levels       = []level{minuteLevel, tenLevel, hourLevel, storageLevel}
)

func (l level) file(t int64) string {
	layout := "20060102"
	if l.monthly {
		layout = "200601"
	}
	return l.name + "-" + time.Unix(t, 0).UTC().Format(layout) + ".bin"
}

// span is the time a file covers; ok is false for a name that isn't one of this level's files.
func (l level) span(file string) (from, to time.Time, ok bool) {
	date, a := strings.CutPrefix(file, l.name+"-")
	date, b := strings.CutSuffix(date, ".bin")
	if !a || !b {
		return
	}
	layout := "20060102"
	if l.monthly {
		layout = "200601"
	}
	from, err := time.Parse(layout, date)
	if err != nil {
		return from, to, false
	}
	if l.monthly {
		return from, from.AddDate(0, 1, 0), true
	}
	return from, from.AddDate(0, 0, 1), true
}

// Subject kinds. A container's disk is recorded under the container itself.
const (
	kindBox       = "box"
	kindContainer = "container" // scope: project
	kindVolume    = "volume"    // scope: Incus pool/project
	kindDatabase  = "database"
	kindPool      = "pool"  // bytes used, bytes reserved
	kindOther     = "other" // other bytes, image bytes
)

type subject struct{ kind, scope, name string }

const unknown16, unknown32 = 0xFFFF, 0xFFFFFFFF

// record is one sample of one subject. Percent in hundredths, memory (swap included) in KiB.
type record struct {
	t, id                    uint32
	cpu, cpuMax, gpu, gpuMax uint16
	mem, memMax              uint32
}

func (r record) append(b []byte) []byte {
	b = binary.LittleEndian.AppendUint32(b, r.t)
	b = binary.LittleEndian.AppendUint32(b, r.id)
	b = binary.LittleEndian.AppendUint16(b, r.cpu)
	b = binary.LittleEndian.AppendUint16(b, r.cpuMax)
	b = binary.LittleEndian.AppendUint16(b, r.gpu)
	b = binary.LittleEndian.AppendUint16(b, r.gpuMax)
	b = binary.LittleEndian.AppendUint32(b, r.mem)
	return binary.LittleEndian.AppendUint32(b, r.memMax)
}

func parseRecord(b []byte) record {
	le := binary.LittleEndian
	return record{t: le.Uint32(b), id: le.Uint32(b[4:]), cpu: le.Uint16(b[8:]), cpuMax: le.Uint16(b[10:]),
		gpu: le.Uint16(b[12:]), gpuMax: le.Uint16(b[14:]), mem: le.Uint32(b[16:]), memMax: le.Uint32(b[20:])}
}

type nameEntry struct {
	ID    uint32 `json:"id"`
	Kind  string `json:"kind"`
	Scope string `json:"scope,omitempty"`
	Name  string `json:"name,omitempty"`
	// Seen is the day it was last measured, within a week: a name goes a year after its last record.
	Seen string `json:"seen"`
}

type namesFile struct {
	Schema   string      `json:"schema"`
	Next     uint32      `json:"next"`
	Subjects []nameEntry `json:"subjects"`
}

const namesSchema = "youeye.usage-names.v1"

// Store keeps the history. Safe for several callers.
type Store struct {
	dir  string
	warn func(format string, args ...any)

	mu         sync.Mutex
	names      map[subject]*nameEntry
	next       uint32
	namesDirty bool
	pending    map[string][]byte // file → records not written yet
	count      []byte            // the last storage count, for storage.json
	recent     []record          // the minutes of the windows still open
	last       int64             // the newest minute added
	ten, hour  int64             // where the open windows began
	flushed    time.Time
	pruned     time.Time
	size       int64
	since      int64
	failing    bool
}

// OpenStore reads what is there. It never fails: a folder it can't use only means that nothing is kept.
func OpenStore(dir string, now time.Time, warn func(format string, args ...any)) *Store {
	s := &Store{dir: dir, warn: warn, names: map[subject]*nameEntry{}, next: 1, pending: map[string][]byte{}}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		warn("the usage history can't be kept: %v", err)
	}
	if err := s.loadNames(); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			warn("the usage history starts again, its list of names can't be read: %v", err)
		}
		for _, l := range levels { // Numbers without names say nothing.
			for _, f := range s.files(l) {
				_ = os.Remove(filepath.Join(dir, f))
			}
		}
	}
	s.flushed, s.pruned = now, now
	s.measure(now) // nothing goes yet: at a start the clock may still be wrong
	s.catchUp(now)
	return s
}

func (s *Store) loadNames() error {
	data, err := os.ReadFile(filepath.Join(s.dir, "names.json"))
	if err != nil {
		return err
	}
	var file namesFile
	if err := json.Unmarshal(data, &file); err != nil {
		return err
	}
	if file.Schema != namesSchema {
		return fmt.Errorf("unknown schema %q", file.Schema)
	}
	s.next = max(1, file.Next)
	for _, e := range file.Subjects {
		s.names[subject{e.Kind, e.Scope, e.Name}] = &e
		s.next = max(s.next, e.ID+1)
	}
	return nil
}

func (s *Store) files(l level) []string {
	entries, _ := os.ReadDir(s.dir)
	var files []string
	for _, e := range entries {
		if _, _, ok := l.span(e.Name()); ok {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	return files
}

// catchUp takes up the windows a restart left open: their minutes are read back from the disk.
func (s *Store) catchUp(now time.Time) {
	limit := now.Add(-minuteLevel.keep).Unix()
	after := func(l level) int64 {
		files := s.files(l)
		for i := len(files) - 1; i >= 0; i-- {
			if t, ok := lastTime(filepath.Join(s.dir, files[i]), l.size); ok {
				if t > now.Unix() {
					return floor(now.Unix(), l.window) // the clock was ahead then
				}
				return max(t+l.window, limit)
			}
		}
		return limit
	}
	s.ten, s.hour = floor(after(tenLevel), 600), floor(after(hourLevel), 3600)
	from := min(s.ten, s.hour)
	for _, f := range s.files(minuteLevel) {
		if _, to, _ := minuteLevel.span(f); to.Unix() <= from {
			continue
		}
		_ = readFile(filepath.Join(s.dir, f), sampleSize, -1, func(b []byte) {
			if r := parseRecord(b); int64(r.t) >= from && int64(r.t) <= now.Unix() {
				s.recent = append(s.recent, r)
				s.last = max(s.last, int64(r.t))
			}
		})
	}
}

func floor(t, step int64) int64 { return t - t%step }

// ids gives each subject its number, a new one when it has none.
func (s *Store) ids(now time.Time) func(sub subject) uint32 {
	day, week := now.UTC().Format("2006-01-02"), now.UTC().AddDate(0, 0, -7).Format("2006-01-02")
	return func(sub subject) uint32 {
		e := s.names[sub]
		if e == nil {
			e = &nameEntry{ID: s.next, Kind: sub.kind, Scope: sub.scope, Name: sub.name, Seen: day}
			s.next++
			s.names[sub], s.namesDirty = e, true
		} else if e.Seen < week {
			e.Seen, s.namesDirty = day, true
		}
		return e.ID
	}
}

// Sample is one subject's minute: a container, or the box itself (Key zero).
type Sample struct {
	Key      Key
	CPU, GPU *float64
	Memory   *uint64 // swap included
}

// Add takes one minute's samples.
func (s *Store) Add(now time.Time, samples []Sample) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := floor(now.Unix(), 60)
	if t < s.last { // The clock was set back: what was open belongs to a time that has not come yet.
		s.recent, s.ten, s.hour = nil, floor(t, 600), floor(t, 3600)
	}
	s.closeWindows(t)
	s.last = t
	id := s.ids(now)
	var minute []byte
	for _, sample := range samples {
		sub := subject{kind: kindBox}
		if sample.Key != (Key{}) {
			sub = subject{kindContainer, sample.Key.Project, sample.Key.Name}
		}
		r := record{t: uint32(t), id: id(sub), cpu: hundredths(sample.CPU), gpu: hundredths(sample.GPU), mem: unknown32}
		if sample.Memory != nil {
			r.mem = uint32(min(*sample.Memory/1024, unknown32-1))
		}
		r.cpuMax, r.gpuMax, r.memMax = r.cpu, r.gpu, r.mem
		s.recent = append(s.recent, r)
		minute = r.append(minute)
	}
	s.queue(minuteLevel, t, minute)
	if s.since == 0 || t < s.since {
		s.since = t
	}
}

func hundredths(v *float64) uint16 {
	if v == nil {
		return unknown16
	}
	return uint16(min(max(*v, 0), 100)*100 + 0.5)
}

func (s *Store) queue(l level, t int64, records []byte) {
	file := l.file(t)
	s.pending[file] = append(s.pending[file], records...)
}

// closeWindows writes the ten minutes and the hours that ended before t.
func (s *Store) closeWindows(t int64) {
	for _, w := range []struct {
		level level
		start *int64
	}{{tenLevel, &s.ten}, {hourLevel, &s.hour}} {
		open := floor(t, w.level.window)
		if *w.start == 0 {
			*w.start = open
		}
		if open <= *w.start {
			continue
		}
		windows := map[int64][]record{}
		for _, r := range s.recent {
			if at := int64(r.t); at >= *w.start && at < open {
				windows[floor(at, w.level.window)] = append(windows[floor(at, w.level.window)], r)
			}
		}
		starts := make([]int64, 0, len(windows))
		for start := range windows {
			starts = append(starts, start)
		}
		sort.Slice(starts, func(i, j int) bool { return starts[i] < starts[j] })
		box := s.names[subject{kind: kindBox}]
		for _, start := range starts {
			var records []byte
			for _, r := range averages(windows[start], box) {
				r.t = uint32(start)
				records = r.append(records)
			}
			s.queue(w.level, start, records)
		}
		*w.start = open
	}
	keep := s.recent[:0]
	for _, r := range s.recent {
		if int64(r.t) >= min(s.ten, s.hour) {
			keep = append(keep, r)
		}
	}
	s.recent = keep
}

// sums adds up one subject's samples.
type sums struct {
	cpu, gpu, mem    float64
	cpus, gpus, mems int
	cpuMax, gpuMax   uint16
	memMax           uint32
}

func (a *sums) add(r record) {
	if r.cpu != unknown16 {
		a.cpu += float64(r.cpu)
		a.cpus++
		a.cpuMax = max(a.cpuMax, r.cpuMax)
	}
	if r.gpu != unknown16 {
		a.gpu += float64(r.gpu)
		a.gpus++
		a.gpuMax = max(a.gpuMax, r.gpuMax)
	}
	if r.mem != unknown32 {
		a.mem += float64(r.mem)
		a.mems++
		a.memMax = max(a.memMax, r.memMax)
	}
}

// over divides by how often the box was measured, not the subject: a container that ran half the time took half on
// average, and the containers add up to the box.
func over(sum float64, own, box int) (float64, bool) {
	if own == 0 {
		return 0, false
	}
	return sum / float64(max(own, box)), true
}

func averages(records []record, box *nameEntry) []record {
	perID, order := map[uint32]*sums{}, []uint32{}
	for _, r := range records {
		if perID[r.id] == nil {
			perID[r.id] = &sums{}
			order = append(order, r.id)
		}
		perID[r.id].add(r)
	}
	whole := &sums{}
	if box != nil && perID[box.ID] != nil {
		whole = perID[box.ID]
	}
	var result []record
	for _, id := range order {
		a := perID[id]
		r := record{id: id, cpu: unknown16, cpuMax: unknown16, gpu: unknown16, gpuMax: unknown16, mem: unknown32, memMax: unknown32}
		if v, ok := over(a.cpu, a.cpus, whole.cpus); ok {
			r.cpu, r.cpuMax = uint16(v+0.5), a.cpuMax
		}
		if v, ok := over(a.gpu, a.gpus, whole.gpus); ok {
			r.gpu, r.gpuMax = uint16(v+0.5), a.gpuMax
		}
		if v, ok := over(a.mem, a.mems, whole.mems); ok {
			r.mem, r.memMax = uint32(v+0.5), a.memMax
		}
		result = append(result, r)
	}
	return result
}

// countFile keeps the last storage count whole, so a restarted Spine has one to answer with.
const countFile = "storage.json"

// AddStorage takes one hourly count.
func (s *Store) AddStorage(now time.Time, count *Storage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := floor(now.Unix(), 60)
	id := s.ids(now)
	var records []byte
	put := func(sub subject, a, b uint64) {
		r := binary.LittleEndian.AppendUint32(records, uint32(t))
		r = binary.LittleEndian.AppendUint32(r, id(sub))
		r = binary.LittleEndian.AppendUint32(r, uint32(min((a+storageUnit/2)/storageUnit, unknown32-1)))
		records = binary.LittleEndian.AppendUint32(r, uint32(min((b+storageUnit/2)/storageUnit, unknown32-1)))
	}
	if data, err := json.Marshal(count); err == nil {
		s.count = data
	}
	for _, p := range count.Pools {
		put(subject{kindPool, "", p.Name}, p.UsedBytes, p.ReservedBytes)
		put(subject{kindOther, "", p.Name}, p.OtherBytes, p.ImageBytes)
	}
	for _, c := range count.Containers {
		put(subject{kindContainer, c.Project, c.Name}, c.Bytes, c.SnapshotBytes)
	}
	for _, v := range count.Volumes {
		put(subject{kindVolume, v.Pool + "/" + v.Project, v.Name}, v.Bytes, v.SnapshotBytes)
	}
	for _, d := range count.Databases {
		put(subject{kindDatabase, "", d.Name}, d.Bytes, 0)
	}
	s.queue(storageLevel, t, records)
	if s.since == 0 || t < s.since {
		s.since = t
	}
}

// FlushIfDue writes what waits, once in five minutes.
func (s *Store) FlushIfDue(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if age := now.Sub(s.flushed); age >= 0 && age < flushEvery-time.Second {
		return
	}
	s.flush(now)
}

// Flush writes what waits now (Spine is about to stop).
func (s *Store) Flush(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.flush(now)
}

func (s *Store) flush(now time.Time) {
	s.flushed = now
	if age := now.Sub(s.pruned); age < 0 || age >= time.Hour {
		s.prune(now)
	}
	err := s.write()
	if err != nil {
		if !s.failing {
			s.warn("the usage history was not written, trying again in 5 minutes: %v", err)
		}
		s.failing = true
		s.dropPending()
		return
	}
	s.failing = false
}

func (s *Store) write() error {
	if s.namesDirty {
		if err := s.saveNames(); err != nil {
			return err
		}
		s.namesDirty = false
	}
	files := sortedNames(s.pending)
	for _, file := range files {
		if strings.HasPrefix(file, minuteLevel.name) && s.size > capBytes {
			delete(s.pending, file) // Even without the old files there is no room: only the averages go on.
			continue
		}
		size := sampleSize
		if strings.HasPrefix(file, storageLevel.name) {
			size = storageSize
		}
		if err := appendRecords(filepath.Join(s.dir, file), size, s.pending[file]); err != nil {
			return err
		}
		s.size += int64(len(s.pending[file]))
		delete(s.pending, file)
	}
	if s.count != nil {
		if err := writeAtomic(filepath.Join(s.dir, countFile), s.count); err != nil {
			return err
		}
		s.count = nil
	}
	return nil
}

// dropPending keeps the memory bounded while the disk is full: the minutes go first.
func (s *Store) dropPending() {
	total := 0
	for _, b := range s.pending {
		total += len(b)
	}
	for _, l := range levels {
		for _, file := range sortedNames(s.pending) {
			if total <= pendingCap {
				return
			}
			if strings.HasPrefix(file, l.name+"-") {
				total -= len(s.pending[file])
				delete(s.pending, file)
			}
		}
	}
}

func (s *Store) saveNames() error {
	file := namesFile{Schema: namesSchema, Next: s.next}
	for _, e := range s.names {
		file.Subjects = append(file.Subjects, *e)
	}
	sort.Slice(file.Subjects, func(i, j int) bool { return file.Subjects[i].ID < file.Subjects[j].ID })
	data, err := json.Marshal(file)
	if err != nil {
		return err
	}
	return writeAtomic(filepath.Join(s.dir, "names.json"), data)
}

func writeAtomic(path string, data []byte) error {
	tmp := path + ".new"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = syncFile(f)
	}
	if closed := f.Close(); err == nil {
		err = closed
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

func header(size int) []byte {
	h := make([]byte, headerSize)
	copy(h, "YEUSAGE1")
	h[8] = byte(size)
	return h
}

// appendRecords adds whole records to a file, and leaves it as it was when the disk has no room for all of them.
func appendRecords(path string, size int, records []byte) error {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	end := info.Size()
	have := make([]byte, headerSize)
	if _, err := f.ReadAt(have, 0); err != nil || string(have) != string(header(size)) {
		end = 0 // new, or cut within its first bytes, or not ours
	} else {
		end -= (end - headerSize) % int64(size) // a record a power cut left in the middle
	}
	data := records
	if end == 0 {
		data = append(header(size), records...)
	}
	if err := f.Truncate(end); err != nil {
		return err
	}
	if _, err = f.WriteAt(data, end); err == nil {
		err = syncFile(f)
	}
	if err != nil {
		_ = f.Truncate(end)
	}
	return err
}

// readFile gives each whole record up to limit bytes of the file (-1: all).
func readFile(path string, size int, limit int64, each func([]byte)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var in io.Reader = f
	if limit >= 0 {
		in = io.LimitReader(f, limit)
	}
	reader := bufio.NewReaderSize(in, 256<<10)
	head := make([]byte, headerSize)
	if _, err := io.ReadFull(reader, head); err != nil || string(head) != string(header(size)) {
		return fmt.Errorf("%s is not a usage file", filepath.Base(path))
	}
	buf := make([]byte, size)
	for {
		if _, err := io.ReadFull(reader, buf); err != nil {
			return nil
		}
		each(buf)
	}
}

func timeAt(path string, size int, last bool) (int64, bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, false
	}
	count := (info.Size() - headerSize) / int64(size)
	if count <= 0 {
		return 0, false
	}
	at := int64(headerSize)
	if last {
		at += (count - 1) * int64(size)
	}
	b := make([]byte, 4)
	if _, err := f.ReadAt(b, at); err != nil {
		return 0, false
	}
	return int64(binary.LittleEndian.Uint32(b)), true
}

func lastTime(path string, size int) (int64, bool)  { return timeAt(path, size, true) }
func firstTime(path string, size int) (int64, bool) { return timeAt(path, size, false) }

// prune deletes the files that are too old, or from a time that hasn't come (the clock was wrong), and the oldest fine
// ones while the folder is over its cap.
func (s *Store) prune(now time.Time) {
	s.pruned = now
	type kept struct {
		file string
		size int64
	}
	s.size = 0
	left := map[string][]kept{}
	for _, l := range levels {
		for _, file := range s.files(l) {
			path := filepath.Join(s.dir, file)
			from, to, _ := l.span(file)
			if to.Add(l.keep).Before(now) || from.After(now.Add(48*time.Hour)) {
				if err := os.Remove(path); err == nil {
					continue
				}
			}
			info, err := os.Stat(path)
			if err != nil {
				continue
			}
			s.size += info.Size()
			if to.After(now) {
				continue // today's or this month's stays
			}
			left[l.name] = append(left[l.name], kept{file, info.Size()})
		}
	}
	for _, l := range levels {
		for _, k := range left[l.name] {
			if s.size <= capBytes*9/10 {
				break
			}
			if err := os.Remove(filepath.Join(s.dir, k.file)); err == nil {
				s.size -= k.size
			}
		}
	}
	s.measure(now)
	oldest := now.UTC().Add(-hourLevel.keep).AddDate(0, 0, -40).Format("2006-01-02")
	for sub, e := range s.names {
		if e.Seen < oldest {
			delete(s.names, sub)
			s.namesDirty = true
		}
	}
}

// measure finds how much the files take and when they begin.
func (s *Store) measure(now time.Time) {
	s.size, s.since = 0, 0
	for _, l := range levels {
		oldest := true
		for _, file := range s.files(l) {
			if size, ok := fileSize(filepath.Join(s.dir, file)); ok {
				s.size += size
			}
			if !oldest {
				continue
			}
			t, ok := firstTime(filepath.Join(s.dir, file), l.size)
			if ok && t <= now.Unix() && (s.since == 0 || t < s.since) {
				s.since = t
			}
			oldest = !ok // the oldest file of a level holds its oldest record
		}
	}
}

// Since is the oldest kept sample; zero before the first.
func (s *Store) Since() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.since == 0 {
		return time.Time{}
	}
	return time.Unix(s.since, 0)
}

func fileSize(path string) (int64, bool) {
	info, err := os.Stat(path)
	if err != nil {
		return 0, false
	}
	return info.Size(), true
}
