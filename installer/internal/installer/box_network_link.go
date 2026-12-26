package installer

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const (
	networkScreenSchema = "youeye.network-screen.v1"
	// networkRootMark is what the root shell says first: the password was right.
	networkRootMark = "youeye-root"
)

// networkProgram is youeye network screen as a process.
type networkProgram struct {
	mu     sync.Mutex
	lines  chan []byte
	closed bool
	ended  chan struct{}
	signal func(os.Signal) error
	// ends is how long it may take to end after its input; it may be starting
	// the first setup again.
	ends time.Duration
}

// startNetworkProgram starts the program and hands its lines to news until it
// ends. With a password it goes through su, which asks for the root password
// on its input as for anyone who isn't root; the password is in no argument, no
// environment and no log, and password is emptied once su has it.
func startNetworkProgram(ctx context.Context, news chan<- networkNews, password []byte) (networkLink, error) {
	command := exec.Command("/usr/local/bin/youeye", "network", "screen")
	if password != nil {
		var err error
		if command, err = networkScreenAsRoot(); err != nil {
			clear(password)
			return nil, err
		}
	}
	command.Stderr = os.Stderr // the journal
	return runNetworkProgram(ctx, command, news, password)
}

func networkScreenAsRoot() (*exec.Cmd, error) {
	account, err := user.Lookup("nobody")
	if err != nil {
		return nil, err
	}
	uid, err := strconv.ParseUint(account.Uid, 10, 32)
	if err != nil {
		return nil, err
	}
	gid, err := strconv.ParseUint(account.Gid, 10, 32)
	if err != nil {
		return nil, err
	}
	return applianceConsoleSUCommand("echo "+networkRootMark+"; exec /usr/local/bin/youeye network screen", uint32(uid), uint32(gid)), nil
}

func runNetworkProgram(ctx context.Context, command *exec.Cmd, news chan<- networkNews, password []byte) (*networkProgram, error) {
	defer clear(password)
	in, err := command.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := command.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := command.Start(); err != nil {
		return nil, err
	}
	program := &networkProgram{lines: make(chan []byte, 16), ended: make(chan struct{}), signal: command.Process.Signal, ends: 30 * time.Second}
	if password != nil {
		program.lines <- append(append(make([]byte, 0, len(password)+1), password...), '\n')
	}
	go program.write(in)
	go func() {
		program.read(ctx, out, news, password != nil)
		_ = command.Wait()
		close(program.ended)
		handOver(ctx, news, networkNews{link: program, ended: true})
	}()
	return program, nil
}

// write empties each line after it was written.
func (program *networkProgram) write(in io.WriteCloser) {
	defer in.Close()
	for line := range program.lines {
		_, _ = in.Write(line)
		clear(line)
	}
}

func (program *networkProgram) read(ctx context.Context, out io.Reader, news chan<- networkNews, asRoot bool) {
	lines := bufio.NewScanner(out)
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		next := networkNews{link: program}
		if asRoot && lines.Text() == networkRootMark {
			next.root, asRoot = true, false
		} else if json.Unmarshal(lines.Bytes(), &next.answer) != nil || next.answer == nil {
			continue // the help of a Spine without the command, or a login's words
		}
		if !handOver(ctx, news, next) {
			return
		}
	}
	// A line that is too long: let the program write and end.
	_, _ = io.Copy(io.Discard, out)
}

func (program *networkProgram) send(request networkRequest) {
	line, err := json.Marshal(request)
	if err != nil {
		return
	}
	program.mu.Lock()
	defer program.mu.Unlock()
	if program.closed {
		return
	}
	select {
	case program.lines <- append(line, '\n'):
	default:
		// The program takes nothing any more; the page's own limits end it.
	}
}

func (program *networkProgram) close() {
	program.mu.Lock()
	defer program.mu.Unlock()
	if program.closed {
		return
	}
	program.closed = true
	close(program.lines)
	go func() {
		// su ends its own program on SIGTERM; SIGKILL would leave it behind.
		for _, last := range []os.Signal{syscall.SIGTERM, syscall.SIGKILL} {
			select {
			case <-program.ended:
				return
			case <-time.After(program.ends):
				_ = program.signal(last)
			}
		}
	}()
}
