package drive

import (
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// Reading an app's file at any place, over downloads that only go forward. SMB clients send several reads at once
// and they arrive in any order, so a download keeps a window of what it brought: a read a little ahead waits for it, a
// read a little behind is answered from memory, and only a real jump starts another download.
const (
	// streamAhead is how far past a download's place a read waits for it instead of starting another one.
	streamAhead = 8 << 20
	// streamKeep is how much of what a download brought stays in memory for reads that come late.
	streamKeep = streamAhead + 2<<20
	// streamChunk is the size of one piece in memory.
	streamChunk = 256 << 10
	// streamsPerFile is how many downloads one open file has at most (a player reads a video's start and end).
	streamsPerFile = 4
	// streamsMemory is what all windows together may hold before each keeps only its last streamLow bytes.
	streamsMemory = 64 << 20
	streamLow     = 1 << 20
	// streamRest is how long nobody reads a file before its windows keep only their last streamLow bytes.
	streamRest = 10 * time.Second
)

// streamed is what all windows hold now.
var streamed atomic.Int64

// errStreamCut is a download that ended before the size it told, or with an error.
var errStreamCut = errors.New("the app's download was cut off")

// appStreams reads one open file.
type appStreams struct {
	open func(ctx context.Context, offset int64) (io.ReadCloser, error)
	// size is the file's (0 or less: read until the download ends).
	size int64
	// doubt is set when size is only what the app's list says, not its downloads: it is told of a download that ends
	// before that size or goes on past it (the file changed), which is then an error, never a file cut off there.
	doubt func()
	// restAfter is streamRest (0), or a test's own.
	restAfter time.Duration

	mu      sync.Mutex
	streams []*appStream // the last used one last
	closed  bool
	// moved is closed (and made anew) whenever a stream moved or ended; freed when one lost its last reader, for the
	// reads that wait for a place (reads that wait for bytes must not wake each other).
	moved, freed chan struct{}
	// read is when the last read began or ended; resting runs rest once nobody reads.
	read    time.Time
	resting *time.Timer
}

// appStream is one download and its window. Its fields are guarded by appStreams.mu; only fill reads the body.
type appStream struct {
	cancel context.CancelFunc
	ctx    context.Context
	body   io.ReadCloser

	chunks     [][]byte
	start, end int64 // the window: the file's bytes [start, end)
	want       int64 // how far a read asked for
	readers    int   // the reads waiting on it
	filling    bool
	resumed    bool // it was open already when the last reads asked for more
	lastMoved  time.Time
	dropped    bool
	err        error // io.EOF at the file's end
}

// readAt is ReadAt for a filesystem request: it waits at most limit (ETIMEDOUT). Fewer bytes than asked come only at
// the file's end; a download that is cut off is an error, never a short file.
func (a *appStreams) readAt(ctx context.Context, dest []byte, off int64, limit time.Duration) (int, error) {
	want := off + int64(len(dest))
	if a.size > 0 {
		want = min(want, a.size)
	}
	if want <= off {
		return 0, nil
	}
	timer := time.NewTimer(limit)
	defer timer.Stop()
	// A slow app may not get to a read that is ahead in time: after a third of it, the read gets its own download.
	slow := time.NewTimer(limit / 3)
	defer slow.Stop()
	a.mu.Lock()
	defer a.mu.Unlock()
	a.awake()
	defer func() { a.read = time.Now() }()
	var s *appStream
	again := false
	for {
		if a.closed {
			return 0, syscall.EBADF
		}
		if s != nil && off < s.start {
			s = nil // its window moved on past this read
		}
		if s == nil {
			if s = a.at(off); s == nil {
				s = a.begin(off)
			}
		}
		if s != nil {
			n := s.copy(dest[:want-off], off)
			if off+int64(n) == want || s.err == io.EOF {
				return n, nil
			}
			if s.err != nil {
				a.drop(s)
				if s.resumed && !again {
					// It ended while nobody read (an app closes a download left idle; a paused player): once more, from here.
					s, again = nil, true
					continue
				}
				return 0, s.err
			}
			s.want = max(s.want, want)
			if !s.filling {
				s.filling, s.resumed = true, s.body != nil
				go a.fill(s)
			}
			s.readers++
		}
		moved := a.moved
		var freed chan struct{}
		if s == nil {
			freed = a.freed
		}
		own := false
		a.mu.Unlock()
		var err error
		select {
		case <-moved:
		case <-freed:
		case <-slow.C:
			own = true
		case <-ctx.Done():
			err = syscall.EINTR
		case <-timer.C:
			err = syscall.ETIMEDOUT
		}
		a.mu.Lock()
		if s != nil {
			if s.readers--; s.readers == 0 {
				again := a.freed
				a.freed = make(chan struct{})
				close(again)
			}
			if err == syscall.ETIMEDOUT && time.Since(s.lastMoved) >= limit/2 {
				a.drop(s) // stuck, not just slow
			}
		}
		if err != nil {
			return 0, err
		}
		if own && s != nil && off > s.end && !s.dropped {
			s = a.begin(off)
		}
	}
}

// awake notes a read, and sees to it that the windows shrink once nobody reads any more.
func (a *appStreams) awake() {
	a.read = time.Now()
	if a.moved == nil {
		a.moved, a.freed = make(chan struct{}), make(chan struct{})
	}
	if a.resting == nil && !a.closed {
		if a.restAfter == 0 {
			a.restAfter = streamRest
		}
		a.resting = time.AfterFunc(a.restAfter, a.rest)
	}
}

// rest shrinks the windows of a file nobody reads now: open files that stay idle must not hold the memory of the ones
// being read.
func (a *appStreams) rest() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return
	}
	for _, s := range a.streams {
		if s.readers > 0 {
			a.read = time.Now()
		}
	}
	if left := a.restAfter - time.Since(a.read); left > 0 {
		a.resting.Reset(left)
		return
	}
	a.resting = nil
	for _, s := range a.streams {
		s.trim(streamLow)
	}
}

// at is the nearest download a read at off can be answered from or wait for.
func (a *appStreams) at(off int64) *appStream {
	found, far := -1, int64(streamAhead)
	for i, s := range a.streams {
		if off < s.start || (s.err != nil && s.err != io.EOF) {
			continue
		}
		away := max(off-s.end, 0)
		if s.err == io.EOF {
			away = 0 // the file ends there
		}
		if away <= far {
			found, far = i, away
		}
	}
	if found < 0 {
		return nil
	}
	s := a.streams[found]
	a.streams = append(append(a.streams[:found:found], a.streams[found+1:]...), s)
	return s
}

// begin starts a download at off, in the place of the one unused longest when there are enough; nil when reads wait
// on every one.
func (a *appStreams) begin(off int64) *appStream {
	if len(a.streams) >= streamsPerFile {
		var old *appStream
		for _, s := range a.streams {
			if s.readers == 0 {
				old = s
				break
			}
		}
		if old == nil {
			return nil
		}
		a.drop(old)
	}
	// The download outlives the request that began it: it ends when it is dropped.
	ctx, cancel := context.WithCancel(context.Background())
	s := &appStream{ctx: ctx, cancel: cancel, start: off, end: off, want: off, lastMoved: time.Now()}
	a.streams = append(a.streams, s)
	return s
}

// prime gives the file a download that is open already, from its start (ctx's cancel ends it).
func (a *appStreams) prime(ctx context.Context, cancel context.CancelFunc, body io.ReadCloser) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.streams = append(a.streams, &appStream{ctx: ctx, cancel: cancel, body: body, lastMoved: time.Now()})
}

// drop ends a download; its window goes with the last read that still holds it.
func (a *appStreams) drop(s *appStream) {
	if s.dropped {
		return
	}
	s.dropped = true
	s.cancel()
	for i, other := range a.streams {
		if other == s {
			a.streams = append(a.streams[:i:i], a.streams[i+1:]...)
			break
		}
	}
	for _, c := range s.chunks {
		streamed.Add(-int64(cap(c)))
	}
	if s.body != nil && !s.filling {
		go s.body.Close()
	}
	if s.err == nil {
		s.err = errStreamCut
	}
	a.tell()
}

func (a *appStreams) tell() {
	if a.moved == nil {
		return // nobody read yet
	}
	close(a.moved)
	a.moved = make(chan struct{})
}

// fill brings the download as far as reads asked for, one goroutine a stream at a time.
func (a *appStreams) fill(s *appStream) {
	a.mu.Lock()
	defer a.mu.Unlock()
	defer func() {
		s.filling = false
		if s.dropped && s.body != nil {
			go s.body.Close()
		}
	}()
	if s.body == nil && !s.dropped {
		at := s.end
		a.mu.Unlock()
		body, err := a.open(s.ctx, at)
		a.mu.Lock()
		if err != nil {
			if !s.dropped {
				s.err = err
				a.tell()
			}
			return
		}
		s.body = body
	}
	for !s.dropped && s.err == nil && s.end < s.want {
		last := len(s.chunks) - 1
		if last < 0 || len(s.chunks[last]) == cap(s.chunks[last]) {
			size := int64(streamChunk)
			if a.size > 0 && a.size > s.end {
				size = min(size, a.size-s.end)
			}
			s.chunks = append(s.chunks, make([]byte, 0, size))
			streamed.Add(size)
			last++
		}
		// The bytes past a chunk's length are nobody else's, so they fill without the lock.
		chunk := s.chunks[last]
		free, at := chunk[len(chunk):cap(chunk)], s.end
		a.mu.Unlock()
		n, err := s.body.Read(free)
		if a.doubt != nil && a.size > 0 {
			end := at + int64(n)
			if end == a.size && err == nil && goesOn(s.body) {
				// Not given before it is known to be the file's end.
				n, err = 0, errStreamCut
			}
			if err == errStreamCut || err == io.EOF && end < a.size {
				a.doubt()
			}
		}
		a.mu.Lock()
		if s.dropped {
			return
		}
		// (Still the last one, but rest may have let go of some before it.)
		s.chunks[len(s.chunks)-1] = chunk[:len(chunk)+n]
		s.end += int64(n)
		if streamed.Load() > streamsMemory {
			s.trim(streamLow)
		} else {
			s.trim(streamKeep)
		}
		if err == io.EOF && a.size > 0 && s.end < a.size {
			err = errStreamCut
		}
		s.err = err
		if n > 0 {
			s.lastMoved = time.Now()
		}
		if n > 0 || err != nil {
			a.tell()
		}
	}
}

// trim lets go of what is more than keep bytes behind the window's end.
func (s *appStream) trim(keep int64) {
	for len(s.chunks) > 1 {
		first := s.chunks[0]
		if s.end-(s.start+int64(len(first))) < keep {
			return
		}
		s.chunks[0] = nil
		s.chunks = s.chunks[1:]
		s.start += int64(len(first))
		streamed.Add(-int64(cap(first)))
	}
}

// copy copies what the window holds from off on.
func (s *appStream) copy(dest []byte, off int64) int {
	if off < s.start || off >= s.end {
		return 0
	}
	n, at := 0, s.start
	for _, c := range s.chunks {
		if next := at + int64(len(c)); off < next && n < len(dest) {
			n += copy(dest[n:], c[off-at:])
			off = next
		}
		at += int64(len(c))
	}
	return n
}

// close ends every download of the file.
func (a *appStreams) close() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closed = true
	if a.resting != nil {
		a.resting.Stop()
	}
	for len(a.streams) > 0 {
		a.drop(a.streams[0])
	}
}
