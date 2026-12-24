package drive

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// manyDocs makes the fake Docs app hold n documents whose sizes take pause each, and counts its calls.
type manyDocs struct {
	lists, sizes atomic.Int32
	pause        atomic.Int64 // each size's, when set later
	refuse       atomic.Int32 // the id whose size the app refuses
	changed      atomic.Int32 // the id of a document changed since
	longer       atomic.Bool  // downloads have 4000 bytes more than the size told
	undated      atomic.Bool  // the app doesn't say when a document changed
}

func (m *manyDocs) serve(f *fakeApps, n int, pause time.Duration, tags int) {
	f.mu.Lock()
	f.tagsStatus = tags
	f.mu.Unlock()
	m.pause.Store(int64(pause))
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		rest, ok := strings.CutPrefix(r.URL.Path, "/api/documents/")
		if !ok {
			return false
		}
		if rest == "" {
			m.lists.Add(1)
			out := make([]any, n)
			for i := range out {
				doc := map[string]any{"id": i + 1, "original_file_name": fmt.Sprintf("doc%04d.pdf", i+1), "tags": []any{1}}
				if !m.undated.Load() {
					doc["modified"] = "2026-03-01T10:00:00Z"
				}
				if int32(i+1) == m.changed.Load() {
					doc["modified"] = "2026-03-02T10:00:00Z"
				}
				out[i] = doc
			}
			writeJSON(w, 200, map[string]any{"results": out, "next": nil})
			return true
		}
		if name, ok := strings.CutSuffix(rest, "/download/"); ok {
			// (Sent in pieces: the download does not tell the size.)
			id, _ := strconv.Atoi(name)
			if m.longer.Load() {
				w.Header().Set("Content-Length", strconv.Itoa(5000+id))
				_, _ = w.Write(make([]byte, 5000+id))
				return true
			}
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
			_, _ = w.Write(make([]byte, 1000+id))
			return true
		}
		m.sizes.Add(1)
		time.Sleep(time.Duration(m.pause.Load()))
		id, _ := strconv.Atoi(strings.Split(rest, "/")[0])
		if int32(id) == m.refuse.Load() {
			writeJSON(w, http.StatusForbidden, map[string]any{"detail": "not this one"})
			return true
		}
		writeJSON(w, 200, map[string]any{"id": json.Number(strconv.Itoa(id)), "size": 1000 + id})
		return true
	})
}

func (m *manyDocs) count() string {
	return fmt.Sprintf("%d lists, %d sizes", m.lists.Swap(0), m.sizes.Swap(0))
}

func unsized(items []appItem) int {
	n := 0
	for _, it := range items {
		if it.Size < 0 {
			n++
		}
	}
	return n
}

// A document list whose tag names the app refuses is asked for once, however many of its files are looked at, and
// again when the refusal is over.
func TestAppsListWithoutTagsIsKept(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	s := d.appsService()
	var ahead atomic.Int64
	s.now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	v := s.appsFor(c, c.People[0])
	for _, status := range []int{0, http.StatusForbidden} {
		var m manyDocs
		m.serve(f, 100, 0, status)
		s.forgetApp(annaID, "docs")
		items, err := v.List(context.Background(), "Docs/All documents")
		if err != nil || len(items) != 100 {
			t.Fatalf("tags %d: %d documents, %v", status, len(items), err)
		}
		for _, it := range items {
			if _, err := v.Stat(context.Background(), "Docs/All documents/"+it.Name); err != nil {
				t.Fatal(err)
			}
		}
		if got := m.count(); got != "1 lists, 100 sizes" {
			t.Errorf("tags %d, a look over SMB: %s", status, got)
		}
		if rec := do("PROPFIND", "/dav/apps/Docs/All%20documents/", nil, "Depth", "1"); rec.Code != http.StatusMultiStatus {
			t.Fatalf("tags %d: %d", status, rec.Code)
		}
		if got := m.count(); got != "0 lists, 0 sizes" {
			t.Errorf("tags %d, a look over WebDAV: %s", status, got)
		}
	}
	// The list without tags is asked for again when their refusal is over, not a whole listKeep after it was made.
	ahead.Store(int64(listKeep / 2))
	s.mu.Lock()
	s.dropList(listKey(annaID, "docs", "All documents\x00\x00files"))
	s.mu.Unlock()
	if items, err := v.List(context.Background(), "Docs/All documents"); err != nil || len(items[0].Tags) != 0 {
		t.Fatalf("within the refusal: %v %v", items[0].Tags, err)
	}
	f.mu.Lock()
	f.tagsStatus = 0
	f.mu.Unlock()
	ahead.Store(int64(listKeep + time.Second))
	if items, err := v.List(context.Background(), "Docs/All documents"); err != nil || strings.Join(items[0].Tags, ",") != "Bills" {
		t.Fatalf("after the refusal: %v %v", items[0].Tags, err)
	}
}

// A reader who leaves while the sizes are asked for does not cut them off: the next one, at once or later, gets the
// whole listing, and nothing is asked twice.
func TestAppsSizesOutliveTheReader(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	s := d.appsService()
	v := s.appsFor(c, c.People[0])
	for _, later := range []bool{false, true} {
		var m manyDocs
		m.serve(f, 100, 20*time.Millisecond, 0)
		s.forgetApp(annaID, "docs")
		short, cancel := context.WithCancel(context.Background())
		go func() {
			for m.sizes.Load() < 8 {
				time.Sleep(time.Millisecond)
			}
			cancel()
		}()
		_, err := v.List(short, "Docs/All documents")
		if err == nil {
			t.Fatal("the first reader stayed")
		}
		if later {
			eventually(t, "the listing nobody waits for", func() bool {
				s.mu.Lock()
				defer s.mu.Unlock()
				return len(s.fetches) == 0
			})
		}
		items, err := v.List(context.Background(), "Docs/All documents")
		if err != nil || len(items) != 100 || unsized(items) != 0 {
			t.Fatalf("later %v: %d documents, %d without a size, %v", later, len(items), unsized(items), err)
		}
		if rec := do("PROPFIND", "/dav/apps/Docs/All%20documents/", nil, "Depth", "1"); strings.Contains(rec.Body.String(), "getcontentlength>0<") {
			t.Errorf("later %v: a document of 0 bytes over WebDAV", later)
		}
		if got := m.count(); got != "1 lists, 100 sizes" {
			t.Errorf("later %v: asked %s", later, got)
		}
	}
}

// sizesDrive is appsDrive with a filesystem limit of limit, and a clock the test puts ahead.
func sizesDrive(t *testing.T, limit time.Duration) (*appsService, *appView, *fakeApps, *atomic.Int64) {
	d, c, f, _ := appsDrive(t)
	oldLimit, oldBudget := fuseLimit, statBudget
	fuseLimit, statBudget = limit, 20*time.Second
	t.Cleanup(func() { fuseLimit, statBudget = oldLimit, oldBudget })
	s, ahead := d.appsService(), new(atomic.Int64)
	s.now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	return s, s.appsFor(c, c.People[0]), f, ahead
}

// look is a listing as the filesystem asks for it.
func look(t *testing.T, v *appView) []appItem {
	t.Helper()
	ctx, cancel := limited(context.Background())
	defer cancel()
	items, err := v.List(ctx, "Docs/All documents")
	if err != nil {
		t.Fatal(err)
	}
	return items
}

// A folder whose sizes take longer than the filesystem waits opens at the first try, the looks after it wait no more,
// and the sizes come into it as they are told. Read again, it has them at once.
func TestAppsBigFolderOpensAtOnce(t *testing.T) {
	_, v, f, ahead := sizesDrive(t, 1500*time.Millisecond)
	var m manyDocs
	m.serve(f, 120, 50*time.Millisecond, 0) // (1.5 s in all)
	items := look(t, v)
	if n := unsized(items); len(items) != 120 || n == 0 || n == 120 {
		t.Fatalf("%d documents, %d without a size at first", len(items), n)
	}
	begun := time.Now()
	for range 20 {
		look(t, v)
	}
	if took := time.Since(begun); took > 400*time.Millisecond {
		t.Errorf("the next looks took %v", took)
	}
	eventually(t, "the other sizes", func() bool { return unsized(look(t, v)) == 0 })
	if got := m.count(); got != "1 lists, 120 sizes" {
		t.Errorf("asked: %s", got)
	}
	m.pause.Store(int64(time.Second))
	for i, read := range []struct {
		changed int32
		asked   string
	}{
		{0, "1 lists, 0 sizes"},
		{120, "1 lists, 1 sizes"}, // only the one that changed
	} {
		ahead.Add(int64(listKeep + time.Second))
		m.changed.Store(read.changed)
		begun := time.Now()
		if n := unsized(look(t, v)); n > 1 || (n == 1 && read.changed == 0) {
			t.Errorf("read again (%d): %d without a size", i, n)
		}
		if took := time.Since(begun); read.changed == 0 && took > 400*time.Millisecond {
			t.Errorf("read again (%d): %v", i, took)
		}
		eventually(t, "the changed one's size", func() bool { return unsized(look(t, v)) == 0 })
		if got := m.count(); got != read.asked {
			t.Errorf("read again (%d): asked %s", i, got)
		}
	}
}

// An app that doesn't say when a document changed is asked for every size again, and none goes missing meanwhile.
func TestAppsUndatedSizesStay(t *testing.T) {
	_, v, f, ahead := sizesDrive(t, 600*time.Millisecond)
	var m manyDocs
	m.undated.Store(true)
	m.serve(f, 60, 0, 0)
	if n := unsized(look(t, v)); n != 0 {
		t.Fatalf("%d without a size at first", n)
	}
	m.count()
	m.pause.Store(int64(100 * time.Millisecond))
	ahead.Store(int64(listKeep + time.Second))
	if n := unsized(look(t, v)); n != 0 {
		t.Errorf("read again: %d without a size", n)
	}
	eventually(t, "every size asked again", func() bool { return m.sizes.Load() == 60 })
}

// A document opens while the sizes of its folder are still being told, with its own size.
func TestAppsOpenDoesNotWaitForSizes(t *testing.T) {
	_, v, f, _ := sizesDrive(t, 600*time.Millisecond)
	var m manyDocs
	m.serve(f, 200, 50*time.Millisecond, 0) // (2.5 s in all)
	look(t, v)
	begun := time.Now()
	r, err := openFuseReader(context.Background(), v, "Docs/All documents/doc0190.pdf")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Release(context.Background())
	if took := time.Since(begun); took > 700*time.Millisecond || r.streams.size != 1190 {
		t.Errorf("opened after %v with %d bytes", took, r.streams.size)
	}
	size := func(name string) int64 {
		ctx, cancel := limited(context.Background())
		defer cancel()
		it, err := v.Stat(ctx, "Docs/All documents/"+name)
		if err != nil {
			t.Fatal(err)
		}
		return it.Size
	}
	if n := size("doc0190.pdf"); n != 1190 {
		t.Errorf("shown with %d bytes after it was opened", n)
	}
	// One whose download is not as long as the app says.
	m.longer.Store(true)
	other, err := openFuseReader(context.Background(), v, "Docs/All documents/doc0191.pdf")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Release(context.Background())
	if n := size("doc0191.pdf"); other.streams.size != 5191 || n != 5191 {
		t.Errorf("opened with %d bytes, shown with %d", other.streams.size, n)
	}
}

// However many folders are left before their sizes were told, a person's app is asked statAtOnce at a time.
func TestAppsSizesAreAskedFewAtATime(t *testing.T) {
	s, _, _, _ := sizesDrive(t, 100*time.Millisecond)
	var now, most, asked atomic.Int32
	for i := range 10 {
		ctx, cancel := limited(context.Background())
		l, err := s.listed(ctx, annaID, "docs", strconv.Itoa(i), func(context.Context) (appList, error) {
			return appList{items: []appItem{{Name: "a", ref: "a", Size: -1}, {Name: "b", ref: "b", Size: -1}},
				size: func(context.Context, string) (int64, bool) {
					n := now.Add(1)
					defer now.Add(-1)
					for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
					}
					time.Sleep(200 * time.Millisecond)
					asked.Add(1)
					return 1, true
				}}, nil
		})
		cancel()
		if err != nil || len(l.items) != 2 {
			t.Fatal(l, err)
		}
	}
	eventually(t, "all of them", func() bool { return asked.Load() == 20 })
	if most.Load() > statAtOnce {
		t.Errorf("%d at a time", most.Load())
	}
}

// Who can wait (the pages, WebDAV) gets every size, also while the filesystem takes the listing as it is.
func TestAppsPatientReaderGetsEverySize(t *testing.T) {
	_, v, f, _ := sizesDrive(t, 600*time.Millisecond)
	var m manyDocs
	m.serve(f, 60, 50*time.Millisecond, 0)
	whole := make(chan int, 1)
	go func() {
		items, err := v.List(context.Background(), "Docs/All documents")
		if err != nil || len(items) != 60 {
			whole <- -1
			return
		}
		whole <- unsized(items)
	}()
	for m.sizes.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	if unsized(look(t, v)) == 0 {
		t.Error("the filesystem waited for all of them")
	}
	if n := <-whole; n != 0 {
		t.Errorf("the patient reader: %d without a size", n)
	}
	if got := m.count(); got != "1 lists, 60 sizes" {
		t.Errorf("asked: %s", got)
	}
}

// One file whose size the app refuses costs only its own size: the others come, and the listing is kept.
func TestAppsOneRefusedSize(t *testing.T) {
	s, v, f, _ := sizesDrive(t, 600*time.Millisecond)
	var m manyDocs
	m.refuse.Store(45)
	m.serve(f, 60, 50*time.Millisecond, 0)
	look(t, v)
	eventually(t, "the other sizes", func() bool { return unsized(look(t, v)) == 1 })
	eventually(t, "the end of the asking", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.fetches) == 0
	})
	look(t, v)
	if got := m.count(); got != "1 lists, 60 sizes" {
		t.Errorf("asked: %s", got)
	}
}

// A change in the app ends the asking for a listing nobody waits for, and only that.
func TestAppsChangeEndsTheAsking(t *testing.T) {
	s, v, f, _ := sizesDrive(t, 300*time.Millisecond)
	var m manyDocs
	m.serve(f, 400, 20*time.Millisecond, 0)
	for range 5 {
		look(t, v)
		s.forgetApp(annaID, "docs")
	}
	time.Sleep(200 * time.Millisecond) // (what was on its way)
	m.count()
	time.Sleep(300 * time.Millisecond)
	if n := m.sizes.Load(); n != 0 {
		t.Errorf("%d sizes asked after the change", n)
	}
	// One who waits still gets the whole listing.
	m.serve(f, 40, 20*time.Millisecond, 0)
	go func() {
		for m.sizes.Load() < 8 {
			time.Sleep(time.Millisecond)
		}
		s.forgetApp(annaID, "docs")
	}()
	items, err := v.List(context.Background(), "Docs/All documents")
	if err != nil || len(items) != 40 || unsized(items) != 0 {
		t.Errorf("who waited: %d documents, %d without a size, %v", len(items), unsized(items), err)
	}
}

// Folders that were left don't take the time of the one someone waits for, and are asked for the rest when they are
// looked at again.
func TestAppsLeftFoldersMakeRoom(t *testing.T) {
	s, _, _, _ := sizesDrive(t, 90*time.Millisecond)
	statBudget = 1500 * time.Millisecond
	folder := func(name string, n int) func(ctx context.Context) (appList, error) {
		return func(ctx context.Context) (appList, error) {
			items := make([]appItem, n)
			for i := range items {
				items[i] = appItem{Name: name, ref: strconv.Itoa(i), Size: -1, dated: true}
			}
			return s.listed(ctx, annaID, "docs", name, func(context.Context) (appList, error) {
				return appList{items: items, size: func(context.Context, string) (int64, bool) {
					time.Sleep(10 * time.Millisecond)
					return 1, true
				}}, nil
			})
		}
	}
	for i := range 8 {
		ctx, cancel := limited(context.Background())
		if _, err := folder("left"+strconv.Itoa(i), 300)(ctx); err != nil {
			t.Fatal(err)
		}
		cancel()
	}
	l, err := folder("mine", 200)(context.Background()) // (0.5 s alone)
	if err != nil || unsized(l.items) != 0 {
		t.Errorf("%d of %d without a size, %v", unsized(l.items), len(l.items), err)
	}
	eventually(t, "the end of the asking", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.fetches) == 0
	})
	l, err = folder("left7", 300)(context.Background())
	if err != nil || unsized(l.items) != 0 {
		t.Errorf("looked at again: %d of %d without a size, %v", unsized(l.items), len(l.items), err)
	}
}

// The same through the mount: the first look into a big folder shows all of it.
func TestFuseBigFolder(t *testing.T) {
	if _, err := os.Stat("/dev/fuse"); err != nil || os.Geteuid() != 0 {
		t.Skip("no /dev/fuse here (or not root)")
	}
	d, _, f, anna, _ := appsDevices(t)
	oldLimit, oldBudget := fuseLimit, statBudget
	fuseLimit, statBudget = 1500*time.Millisecond, 6*time.Second
	t.Cleanup(func() { fuseLimit, statBudget = oldLimit, oldBudget })
	var m manyDocs
	m.serve(f, 200, 50*time.Millisecond, http.StatusForbidden)
	at := filepath.Join(t.TempDir(), "apps")
	mounted, err := d.mountApps(at)
	if err != nil {
		t.Skipf("FUSE can't be mounted here: %v", err)
	}
	t.Cleanup(mounted.stop)
	folder := filepath.Join(at, smbUser(anna.Login), "Docs", "All documents")
	entries, err := os.ReadDir(folder)
	if err != nil || len(entries) != 200 {
		t.Fatalf("the first look: %d documents, %v", len(entries), err)
	}
	if data, err := os.ReadFile(filepath.Join(folder, "doc0190.pdf")); err != nil || len(data) != 1190 {
		t.Errorf("a document read meanwhile: %d bytes, %v", len(data), err)
	}
	eventually(t, "every size", func() bool {
		for i, e := range entries {
			if info, err := os.Stat(filepath.Join(folder, e.Name())); err != nil || info.Size() != int64(1001+i) {
				return false
			}
		}
		return true
	})
	if got := m.count(); got != "1 lists, 201 sizes" {
		t.Errorf("asked: %s", got)
	}
}

// A document list with tag names and no sizes, looked into once a day: only what is new or changed is asked for.
func TestAppsSizesStayForTheNextDay(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	s := d.appsService()
	now := time.Now()
	s.now = func() time.Time { return now }
	v := s.appsFor(c, c.People[0])
	var m manyDocs
	m.serve(f, 100, 0, 0)
	look := func(want string) {
		t.Helper()
		items, err := v.List(context.Background(), "Docs/All documents")
		if err != nil || len(items) != 100 || unsized(items) != 0 {
			t.Fatalf("%d documents, %d without a size, %v", len(items), unsized(items), err)
		}
		if got := m.count(); got != want {
			t.Fatalf("asked for %s, not %s", got, want)
		}
	}
	look("1 lists, 100 sizes")
	for _, later := range []time.Duration{2 * time.Hour, 23 * time.Hour, 25 * time.Hour} {
		now = now.Add(later)
		look("1 lists, 0 sizes")
	}
	m.changed.Store(7)
	now = now.Add(25 * time.Hour)
	look("1 lists, 1 sizes")
}

// Listings leave memory a minute after their time is over, whoever looked at them last, and never take more than their
// share of it.
func TestAppsListingsLeaveMemory(t *testing.T) {
	d, _, _, _ := appsDrive(t)
	s := d.appsService()
	now := time.Now()
	dated := now
	s.now = func() time.Time { return now }
	look := func(folder string, files int, size func(context.Context, string) (int64, bool)) {
		t.Helper()
		if _, err := s.listed(context.Background(), annaID, "photos", folder, func(context.Context) (appList, error) {
			items := make([]appItem, files)
			for i := range items {
				id := fmt.Sprint(i)
				items[i] = appItem{Name: "IMG_" + id + ".jpg", ref: "0b2c8f64-6f0e-4f0e-9f59-" + id, Size: 1, Type: "image/jpeg", Modified: dated, dated: true}
				if size != nil {
					items[i].Size = -1
				}
			}
			return appList{items: items, size: size}, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	held := func() (folders string, bytes int) {
		s.mu.Lock()
		defer s.mu.Unlock()
		var names []string
		for k, l := range s.lists {
			if len(l.items) > 0 {
				names = append(names, k[strings.LastIndex(k, "/")+1:])
			}
		}
		slices.Sort(names)
		return strings.Join(names, ","), s.listsBytes
	}
	look("one", 100000, nil)
	_, one := held()
	if one < 20<<20 || one > listsBytesMost {
		t.Fatalf("100000 photos count as %d bytes", one)
	}
	look("two", 100000, nil)
	if got, bytes := held(); got != "two" || bytes != one {
		t.Fatalf("over the most there may be: %s in %d bytes", got, bytes)
	}
	now = now.Add(listKeep / 2)
	look("small", 100, nil)
	look("small too", 100, nil)
	s.tidyLists()
	if got, _ := held(); got != "small,small too,two" {
		t.Fatalf("before their time is over: %s", got)
	}
	now = now.Add(listKeep / 2)
	s.tidyLists()
	if got, _ := held(); got != "small,small too" {
		t.Fatalf("after the first's time: %s", got)
	}
	if s.listsTimer == nil {
		t.Fatal("nothing looks again")
	}
	now = now.Add(listKeep)
	s.tidyLists()
	if got, bytes := held(); got != "" || bytes != 0 || s.listsCount != 0 || s.listsTimer != nil {
		t.Fatalf("after everyone's time: %q, %d bytes, %d items", got, bytes, s.listsCount)
	}
	// The oldest goes first.
	for _, name := range []string{"a", "b", "c"} {
		look(name, 55000, nil)
	}
	if got, _ := held(); got != "b,c" {
		t.Fatalf("a third over the most: %s", got)
	}
	// Sizes that were asked for one by one stay, in much less.
	now = now.Add(2 * listKeep)
	s.tidyLists()
	look("asked", 20000, func(context.Context, string) (int64, bool) { return 7, true })
	_, full := held()
	now = now.Add(2 * listKeep)
	s.tidyLists()
	if got, bytes := held(); got != "" || bytes == 0 || bytes > full/2 {
		t.Fatalf("the sizes: %q, %d of %d bytes", got, bytes, full)
	}
	var asked atomic.Int64
	look("asked", 20000, func(context.Context, string) (int64, bool) { asked.Add(1); return 7, true })
	if asked.Load() != 0 {
		t.Fatalf("%d sizes asked for again", asked.Load())
	}
	now = now.Add(listsStay + listKeep)
	s.tidyLists()
	if len(s.lists) != 0 || s.listsBytes != 0 {
		t.Fatalf("two days later: %d listings, %d bytes", len(s.lists), s.listsBytes)
	}
}
