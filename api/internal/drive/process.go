package drive

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Processes starts Drive's children, which end with Drive, and reaps those that end. Where Drive is the container's
// first process, Samba's orphans come to it too; it waits for all of them here, in one place (exec.Cmd's own Wait
// would race this reaper), and hands each of its own children's ends to whoever started it.
type Processes struct {
	mu      sync.Mutex
	waiters map[int]waiter
	// early keeps the ends of children that ended before Start recorded them.
	early map[int]syscall.WaitStatus
}

// waiter is a child someone waits for: where its end goes, and what lets the thread that started it go.
type waiter struct {
	status chan syscall.WaitStatus
	ended  chan struct{}
}

// NewProcesses starts the reaper. It runs as long as the process: a child that ends while Drive stops is reaped too,
// or whoever waits for it (smbd's stop) would wait forever.
func NewProcesses() *Processes {
	p := &Processes{waiters: map[int]waiter{}, early: map[int]syscall.WaitStatus{}}
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGCHLD)
	go func() {
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-signals:
			case <-tick.C:
			}
			p.reap()
		}
	}()
	return p
}

func (p *Processes) reap() {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if pid <= 0 || err != nil {
			return
		}
		p.mu.Lock()
		if w, ok := p.waiters[pid]; ok {
			delete(p.waiters, pid)
			w.status <- status
			close(w.ended)
		} else {
			p.early[pid] = status
		}
		p.mu.Unlock()
	}
}

// Start starts a child with the given output and returns a channel its end arrives on.
func (p *Processes) Start(path string, args []string, stdout, stderr *os.File, env []string) (int, <-chan syscall.WaitStatus, error) {
	stdin, err := os.Open(os.DevNull)
	if err != nil {
		return 0, nil, err
	}
	defer stdin.Close()
	return p.start(path, args, stdin, stdout, stderr, env, false)
}

func (p *Processes) start(path string, args []string, stdin, stdout, stderr *os.File, env []string, group bool) (int, <-chan syscall.WaitStatus, error) {
	ch, ended := make(chan syscall.WaitStatus, 1), make(chan struct{})
	p.mu.Lock()
	defer p.mu.Unlock()
	// The kernel kills the child when Drive ends, however it ends: the container stops only with its last process, and
	// Incus starts it again only then. smbd's own children end with smbd, its helper that lists the shares a minute
	// after it was last used.
	proc, err := startOnOwnThread(path, append([]string{path}, args...), &os.ProcAttr{
		Env:   env,
		Files: []*os.File{stdin, stdout, stderr},
		Sys:   &syscall.SysProcAttr{Setpgid: group, Pdeathsig: syscall.SIGKILL},
	}, ended)
	if err != nil {
		return 0, nil, err
	}
	pid := proc.Pid
	_ = proc.Release()
	if status, ok := p.early[pid]; ok {
		delete(p.early, pid)
		ch <- status
		close(ended)
	} else {
		p.waiters[pid] = waiter{ch, ended}
	}
	// Ends no one waits for (orphans) are dropped after a while, so the table stays small.
	if len(p.early) > 256 {
		p.early = map[int]syscall.WaitStatus{}
	}
	return pid, ch, nil
}

// startOnOwnThread starts a child on a thread that is kept until ended: Linux sends Pdeathsig when the thread that
// started the child ends, not the process.
func startOnOwnThread(path string, argv []string, attr *os.ProcAttr, ended <-chan struct{}) (*os.Process, error) {
	type result struct {
		proc *os.Process
		err  error
	}
	started := make(chan result, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		proc, err := os.StartProcess(path, argv, attr)
		started <- result{proc, err}
		if err == nil {
			<-ended
		}
	}()
	r := <-started
	return r.proc, r.err
}

// notPassedOn runs do, which opens device in a way that children would inherit, and has no child inherit it: none is
// started between the two.
func notPassedOn(device string, do func() error) error {
	syscall.ForkLock.RLock()
	defer syscall.ForkLock.RUnlock()
	if err := do(); err != nil {
		return err
	}
	fds, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return err
	}
	for _, e := range fds {
		if to, err := os.Readlink("/proc/self/fd/" + e.Name()); err == nil && to == device {
			if fd, err := strconv.Atoi(e.Name()); err == nil {
				syscall.CloseOnExec(fd)
			}
		}
	}
	return nil
}

// Output runs a short command and returns what it wrote to stdout, within timeout.
func (p *Processes) Output(ctx context.Context, timeout time.Duration, path string, args ...string) ([]byte, error) {
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	pid, done, err := p.Start(path, args, w, os.Stderr, os.Environ())
	w.Close()
	if err != nil {
		return nil, err
	}
	out := make(chan []byte, 1)
	go func() {
		var buf bytes.Buffer
		_, _ = io.Copy(&buf, io.LimitReader(r, 4<<20))
		_, _ = io.Copy(io.Discard, r)
		out <- buf.Bytes()
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case status := <-done:
		data := <-out
		if !status.Exited() || status.ExitStatus() != 0 {
			return data, fmt.Errorf("%s ended with %v", path, status)
		}
		return data, nil
	case <-timer.C:
	case <-ctx.Done():
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	<-done
	return nil, errors.New(path + " did not finish in time")
}

// Smbd runs Samba's smbd and starts it again when it ends, after a pause that grows while it keeps ending.
type Smbd struct {
	Path string
	Conf string
	Log  *slog.Logger
	Proc *Processes
	// Line is called with each line smbd writes (Drive reads its sign-ins there); may be nil.
	Line func(string)

	mu  sync.Mutex
	pid int
}

// smbdNoise are lines smbd writes that say nothing useful in a container (it looks for a block device behind each
// share to read quotas from; ZFS gives the Home's limit as the folder's size instead).
var smbdNoise = []string{"sys_path_to_bdev() failed", "Profiling turned OFF"}

// forward copies smbd's output to Drive's, one line at a time, without the noise, and hands each line to Line.
func (s *Smbd) forward(r io.Reader) {
	for {
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 64<<10), 1<<20)
		for scanner.Scan() {
			s.line(scanner.Text())
		}
		// An over-long line is dropped and reading goes on, so smbd never blocks on a full pipe.
		if !errors.Is(scanner.Err(), bufio.ErrTooLong) {
			return
		}
	}
}

func (s *Smbd) line(line string) {
	for _, n := range smbdNoise {
		if strings.Contains(line, n) {
			return
		}
	}
	fmt.Fprintln(os.Stdout, line)
	if s.Line != nil {
		s.Line(line)
	}
}

// Run keeps smbd running until ctx ends, then stops it (SIGTERM, then SIGKILL after 10 s).
func (s *Smbd) Run(ctx context.Context) {
	pause := time.Second
	r, w, err := os.Pipe()
	if err != nil {
		s.Log.Error("smbd's output pipe", "error", err)
		return
	}
	go s.forward(r)
	defer w.Close()
	for {
		started := time.Now()
		pid, done, err := s.Proc.Start(s.Path, []string{"--foreground", "--no-process-group", "--debug-stdout", "-s", s.Conf},
			w, w, []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8"})
		if err != nil {
			s.Log.Error("smbd did not start", "error", err)
		} else {
			s.mu.Lock()
			s.pid = pid
			s.mu.Unlock()
			select {
			case status := <-done:
				s.Log.Warn("smbd ended", "status", status.ExitStatus(), "signal", status.Signal())
			case <-ctx.Done():
				_ = syscall.Kill(pid, syscall.SIGTERM)
				select {
				case <-done:
				case <-time.After(10 * time.Second):
					_ = syscall.Kill(pid, syscall.SIGKILL)
					<-done
				}
				return
			}
			s.mu.Lock()
			s.pid = 0
			s.mu.Unlock()
		}
		if time.Since(started) > time.Minute {
			pause = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(pause):
		}
		if pause < time.Minute {
			pause *= 2
		}
	}
}

// Running says whether smbd runs now.
func (s *Smbd) Running() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pid > 0
}

// Reload asks smbd to read smb.conf again.
func (s *Smbd) Reload() {
	s.mu.Lock()
	pid := s.pid
	s.mu.Unlock()
	if pid > 0 {
		_ = syscall.Kill(pid, syscall.SIGHUP)
	}
}
