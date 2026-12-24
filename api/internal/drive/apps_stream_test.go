package drive

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeDownload serves data from an offset on, counting how often a download began.
type fakeDownload struct {
	data  []byte
	opens atomic.Int32
	// cutAt ends a download with cutErr there (0: never); idle ends one nobody read for that long.
	cutAt  atomic.Int64
	cutErr error
	idle   time.Duration
	piece  int
}

type fakeBody struct {
	f      *fakeDownload
	ctx    context.Context
	at     int64
	last   time.Time
	closed atomic.Bool
}

func (f *fakeDownload) open(ctx context.Context, off int64) (io.ReadCloser, error) {
	f.opens.Add(1)
	time.Sleep(time.Millisecond)
	return &fakeBody{f: f, ctx: ctx, at: off, last: time.Now()}, nil
}

func (b *fakeBody) Read(p []byte) (int, error) {
	if b.ctx.Err() != nil || (b.f.idle > 0 && time.Since(b.last) > b.f.idle) {
		return 0, context.Canceled
	}
	b.last = time.Now()
	end := int64(len(b.f.data))
	cut := b.f.cutAt.Load()
	if cut > 0 && b.at >= cut {
		return 0, b.f.cutErr
	}
	if cut > 0 {
		end = min(end, cut)
	}
	if b.at >= end {
		return 0, io.EOF
	}
	if b.f.piece > 0 {
		p = p[:min(len(p), b.f.piece)]
	}
	n := copy(p, b.f.data[b.at:end])
	b.at += int64(n)
	return n, nil
}

func (b *fakeBody) Close() error { b.closed.Store(true); return nil }

func randomBytes(n int) []byte {
	raw := make([]byte, n)
	rand.New(rand.NewSource(1)).Read(raw)
	return raw
}

// readAll copies a file as an SMB client does: workers threads, each taking the next request of 1 MiB and reading it
// in pieces of 128 KiB. Like one, it asks for no more than workers requests past the oldest that is not answered yet,
// however the threads get their turns.
func readAll(t *testing.T, a *appStreams, size, workers int) []byte {
	t.Helper()
	const request, piece = 1 << 20, 128 << 10
	out := make([]byte, size)
	read := func(from int) {
		for at := from; at < min(from+request, size); at += piece {
			want := min(piece, size-at)
			n, err := a.readAt(context.Background(), out[at:at+want], int64(at), 10*time.Second)
			if err != nil || n != want {
				t.Errorf("read %d+%d: %d %v", at, want, n, err)
				return
			}
		}
	}
	var mu sync.Mutex
	turn := sync.NewCond(&mu)
	next, oldest, answered := 0, 0, map[int]bool{}
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			mu.Lock()
			defer mu.Unlock()
			for next*request < size {
				mine := next
				next++
				for mine >= oldest+workers {
					turn.Wait()
				}
				mu.Unlock()
				read(mine * request)
				mu.Lock()
				for answered[mine] = true; answered[oldest]; oldest++ {
				}
				turn.Broadcast()
			}
		})
	}
	wg.Wait()
	return out
}

func TestStreamsParallelReads(t *testing.T) {
	f := &fakeDownload{data: randomBytes(24<<20 + 12345), piece: 32 << 10}
	for _, size := range []int64{int64(len(f.data)), 0} {
		f.opens.Store(0)
		a := &appStreams{open: f.open, size: size}
		defer a.close()
		const workers = 8
		if got := readAll(t, a, len(f.data), workers); !bytes.Equal(got, f.data) {
			t.Fatal("not the file")
		}
		// Reads that arrive out of order at the start may each begin a download; the rest share them.
		if n := f.opens.Load(); n > workers {
			t.Fatalf("%d downloads for one copy", n)
		}
		if held := streamed.Load(); held > streamKeep*streamsPerFile {
			t.Fatalf("%d bytes held", held)
		}
		if n, err := a.readAt(context.Background(), make([]byte, 10), int64(len(f.data)), time.Second); n != 0 || err != nil {
			t.Fatalf("past the end: %d %v", n, err)
		}
		a.close()
		if held := streamed.Load(); held != 0 {
			t.Fatalf("%d bytes held after the close", held)
		}
		if _, err := a.readAt(context.Background(), make([]byte, 1), 0, time.Second); err != syscall.EBADF {
			t.Fatalf("a read after the close: %v", err)
		}
	}
}

func TestStreamsWithLittleMemory(t *testing.T) {
	streamed.Add(streamsMemory + 1)
	defer streamed.Add(-streamsMemory - 1)
	f := &fakeDownload{data: randomBytes(20 << 20)}
	a := &appStreams{open: f.open, size: int64(len(f.data))}
	defer a.close()
	if got := readAll(t, a, len(f.data), 8); !bytes.Equal(got, f.data) {
		t.Fatal("not the file")
	}
	if held := streamed.Load() - streamsMemory - 1; held > (streamLow+2*streamChunk)*streamsPerFile {
		t.Fatalf("%d bytes held", held)
	}
}

func TestStreamsJumps(t *testing.T) {
	f := &fakeDownload{data: randomBytes(100 << 20)}
	a := &appStreams{open: f.open, size: int64(len(f.data))}
	defer a.close()
	// A player: the end, then the start and the middle side by side.
	at := []int64{99 << 20, 0, 50 << 20}
	for i := range 90 {
		buf := make([]byte, 64<<10)
		off := at[i%3]
		at[i%3] += int64(len(buf))
		if off >= a.size {
			continue
		}
		n, err := a.readAt(context.Background(), buf, off, time.Second)
		if err != nil || !bytes.Equal(buf[:n], f.data[off:off+int64(n)]) || n == 0 {
			t.Fatalf("%d: %d %v", off, n, err)
		}
	}
	if n := f.opens.Load(); n != 3 {
		t.Fatalf("%d downloads for three places", n)
	}
	// More places at once than downloads: each is still answered.
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Go(func() {
			off := int64(i) * 5 << 20
			buf := make([]byte, 100<<10)
			if n, err := a.readAt(context.Background(), buf, off, 5*time.Second); err != nil || !bytes.Equal(buf[:n], f.data[off:off+int64(n)]) || n != len(buf) {
				t.Errorf("%d: %d %v", off, n, err)
			}
		})
	}
	wg.Wait()
	if len(a.streams) > streamsPerFile {
		t.Fatalf("%d downloads open", len(a.streams))
	}
}

func TestStreamsEndings(t *testing.T) {
	ctx := context.Background()
	data := randomBytes(3 << 20)
	buf := make([]byte, 100<<10)
	// A download cut off is an error, whether it says so or just ends early, and the next read tries again.
	for _, end := range []error{io.ErrUnexpectedEOF, io.EOF} {
		f := &fakeDownload{data: data, cutErr: end}
		f.cutAt.Store(50 << 10)
		a := &appStreams{open: f.open, size: int64(len(data))}
		if n, err := a.readAt(ctx, buf, 0, time.Second); err == nil {
			t.Fatalf("%v: a cut download gave %d bytes", end, n)
		}
		if n := f.opens.Load(); n != 1 {
			t.Fatalf("%v: %d downloads", end, n)
		}
		f.cutAt.Store(0)
		if n, err := a.readAt(ctx, buf, 0, time.Second); err != nil || !bytes.Equal(buf[:n], data[:n]) || n != len(buf) {
			t.Fatalf("%v: the next read: %d %v", end, n, err)
		}
		a.close()
	}
	// A download the app closed while nobody read goes on with another.
	f := &fakeDownload{data: data, idle: 50 * time.Millisecond}
	a := &appStreams{open: f.open, size: int64(len(data))}
	defer a.close()
	if _, err := a.readAt(ctx, buf, 0, time.Second); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	off := int64(2 << 20)
	if n, err := a.readAt(ctx, buf, off, time.Second); err != nil || n != len(buf) || !bytes.Equal(buf, data[off:off+int64(n)]) {
		t.Fatalf("after a pause: %d %v", n, err)
	}
	if n := f.opens.Load(); n != 2 {
		t.Fatalf("%d downloads", n)
	}
	// An app that fails answers every waiting read with the error, and no read tries twice.
	fail := errors.New("no")
	var tries atomic.Int32
	bad := &appStreams{size: 10 << 20, open: func(context.Context, int64) (io.ReadCloser, error) {
		tries.Add(1)
		time.Sleep(50 * time.Millisecond)
		return nil, fail
	}}
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			if _, err := bad.readAt(ctx, make([]byte, 1000), int64(i)*1000, time.Second); !errors.Is(err, fail) {
				t.Errorf("a failing app: %v", err)
			}
		})
	}
	wg.Wait()
	// (How many share a try depends on the order they arrive in: those in falling order each begin their own, and one
	// that waited for a place begins another when a download has failed.)
	if n := tries.Load(); n > 8 {
		t.Fatalf("%d tries for 8 reads", n)
	}
	// An interrupted read ends at once and leaves the download to the others.
	stuck := &appStreams{size: 100, open: func(ctx context.Context, _ int64) (io.ReadCloser, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if _, err := stuck.readAt(short, buf, 0, time.Second); err != syscall.EINTR {
		t.Fatalf("interrupted: %v", err)
	}
	if _, err := stuck.readAt(ctx, buf, 0, 50*time.Millisecond); err != syscall.ETIMEDOUT {
		t.Fatalf("stuck: %v", err)
	}
	if len(stuck.streams) != 0 {
		t.Fatal("a stuck download is kept")
	}
	stuck.close()
}

// dripBody gives first bytes at once, then piece bytes every pause (0: nothing until it is dropped).
type dripBody struct {
	ctx    context.Context
	data   []byte
	at     int64
	first  int
	piece  int
	pause  time.Duration
	begun  bool
	closed atomic.Bool
}

func (b *dripBody) Read(p []byte) (int, error) {
	n := b.first
	if b.begun {
		if b.pause == 0 {
			<-b.ctx.Done()
			return 0, b.ctx.Err()
		}
		time.Sleep(b.pause)
		n = b.piece
	}
	b.begun = true
	n = copy(p[:min(n, len(p))], b.data[b.at:])
	b.at += int64(n)
	return n, b.ctx.Err()
}

func (b *dripBody) Close() error { b.closed.Store(true); return nil }

func TestStreamsWaitingReadsSleep(t *testing.T) {
	data := randomBytes(40 << 20)
	a := &appStreams{size: int64(len(data)), open: func(ctx context.Context, off int64) (io.ReadCloser, error) {
		return &dripBody{ctx: ctx, data: data, at: off, first: 16 << 10}, nil
	}}
	defer a.close()
	var wg sync.WaitGroup
	for _, off := range []int64{0, 30 << 20} {
		wg.Go(func() {
			if _, err := a.readAt(context.Background(), make([]byte, 128<<10), off, 400*time.Millisecond); err != syscall.ETIMEDOUT {
				t.Errorf("%d: %v", off, err)
			}
		})
	}
	channels := func() (chan struct{}, chan struct{}) {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.moved, a.freed
	}
	time.Sleep(150 * time.Millisecond)
	moved, freed := channels()
	if moved == nil || freed == nil {
		t.Fatal("nothing waits")
	}
	time.Sleep(100 * time.Millisecond)
	// Nothing arrived, so nobody woke: two waiting reads must not keep waking each other.
	if m, f := channels(); m != moved || f != freed {
		t.Fatal("reads that wait for bytes woke each other")
	}
	wg.Wait()
}

func TestStreamsSlowAppReadAhead(t *testing.T) {
	data := randomBytes(8 << 20)
	var opens atomic.Int32
	a := &appStreams{size: int64(len(data)), open: func(ctx context.Context, off int64) (io.ReadCloser, error) {
		opens.Add(1)
		return &dripBody{ctx: ctx, data: data, at: off, first: 1 << 10, piece: 1 << 10, pause: 10 * time.Millisecond}, nil
	}}
	defer a.close()
	buf := make([]byte, 4<<10)
	if n, err := a.readAt(context.Background(), buf, 0, 2*time.Second); err != nil || n != len(buf) {
		t.Fatalf("the start: %d %v", n, err)
	}
	// 4 MiB ahead of a download of 100 KiB a second: it gets there with its own.
	off := int64(4 << 20)
	if n, err := a.readAt(context.Background(), buf, off, 900*time.Millisecond); err != nil || !bytes.Equal(buf[:n], data[off:off+int64(n)]) || n != len(buf) {
		t.Fatalf("ahead: %d %v", n, err)
	}
	if n := opens.Load(); n != 2 {
		t.Fatalf("%d downloads", n)
	}
}

func TestStreamsRest(t *testing.T) {
	f := &fakeDownload{data: randomBytes(12 << 20)}
	a := &appStreams{open: f.open, size: int64(len(f.data)), restAfter: 50 * time.Millisecond}
	defer a.close()
	before := streamed.Load()
	buf := make([]byte, 128<<10)
	for off := int64(0); off < 11<<20; off += int64(len(buf)) {
		if _, err := a.readAt(context.Background(), buf, off, time.Second); err != nil {
			t.Fatal(err)
		}
	}
	for end := time.Now().Add(2 * time.Second); streamed.Load()-before > streamLow+2*streamChunk; {
		if time.Now().After(end) {
			t.Fatalf("an idle file holds %d bytes", streamed.Load()-before)
		}
		time.Sleep(10 * time.Millisecond)
	}
	// The same download goes on.
	off := int64(11 << 20)
	if n, err := a.readAt(context.Background(), buf, off, time.Second); err != nil || !bytes.Equal(buf[:n], f.data[off:off+int64(n)]) || f.opens.Load() != 1 {
		t.Fatalf("after the rest: %d %v, %d downloads", n, err, f.opens.Load())
	}
}
