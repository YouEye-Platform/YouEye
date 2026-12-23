package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// SMBSession is one signed-in SMB session as smbstatus lists it: the smbd process that serves the client's connection
// and the uid it runs as. smbstatus names the user by that uid, and all of a person's devices share it, so which device
// it is comes from smbd's own sign-in lines (signIns).
type SMBSession struct {
	UID int
	PID int
}

// ParseSMBStatus reads `smbstatus --json` (Samba 4.16 and later): its "sessions", each with its uid and the smbd
// process that serves it.
func ParseSMBStatus(raw []byte) ([]SMBSession, error) {
	var doc struct {
		Sessions map[string]struct {
			UID      json.RawMessage `json:"uid"`
			ServerID struct {
				PID json.RawMessage `json:"pid"`
			} `json:"server_id"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	var out []SMBSession
	for _, s := range doc.Sessions {
		pid, uid := jsonInt(s.ServerID.PID), jsonInt(s.UID)
		if pid > 1 && uid > 0 {
			out = append(out, SMBSession{UID: uid, PID: pid})
		}
	}
	return out, nil
}

// jsonInt reads a number smbstatus writes either as a number or as a string; -1 when it is neither.
func jsonInt(raw json.RawMessage) int {
	var n int
	if json.Unmarshal(raw, &n) == nil {
		return n
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		if n, err := strconv.Atoi(text); err == nil {
			return n
		}
	}
	return -1
}

// A login as Drive makes them (username~number), in any case: Samba matches user names case-insensitively, so a
// device that types Anna~3 signs in as anna~3.
const loginPattern = `[A-Za-z][A-Za-z0-9._-]{2,31}~[0-9]{1,9}`

// authLine matches smbd's line for a successful sign-in (auth_audit level 3, `debug syslog format = always`): the smbd
// process and the device login. Every field the client chooses is matched without brackets, so no name it sends can
// make a line look like someone else's sign-in.
var authLine = regexp.MustCompile(`smbd\[([0-9]+)\]: Auth: \[[A-Za-z0-9,()_ ]*\] user \[[^\[\]]*\]\\\[(` + loginPattern +
	`)\] at \[[^\[\]]*\] with \[[^\[\]]*\] status \[NT_STATUS_OK\] workstation \[[^\[\]]*\] remote host \[[^\[\]]*\] ` +
	`became \[[^\[\]]*\]\\\[(` + loginPattern + `)\]`)

// ParseAuthLine reads a successful SMB sign-in from a line of smbd's output.
func ParseAuthLine(line string) (pid int, login string, ok bool) {
	m := authLine.FindStringSubmatch(line)
	if m == nil || !strings.EqualFold(m[2], m[3]) {
		return 0, "", false
	}
	pid, err := strconv.Atoi(m[1])
	if err != nil || pid <= 1 {
		return 0, "", false
	}
	return pid, strings.ToLower(m[3]), true
}

// signIns remembers which device logins signed in on each smbd process.
type signIns struct {
	mu   sync.Mutex
	pids map[int]*signInsOf
	// news has something in it once a computer signed in since it was last read (keepAccess).
	news chan struct{}
}

// came is what a new sign-in is told on.
func (s *signIns) came() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.newsNow()
}

func (s *signIns) newsNow() chan struct{} {
	if s.news == nil {
		s.news = make(chan struct{}, 1)
	}
	return s.news
}

// any is whether a computer is connected, as far as Drive knows (watchSessions forgets those that left).
func (s *signIns) any() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.pids) > 0
}

type signInsOf struct {
	logins map[string]bool
	seen   time.Time
}

func (s *signIns) add(pid int, login string, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pids == nil {
		s.pids = map[int]*signInsOf{}
	}
	of := s.pids[pid]
	if of == nil {
		of = &signInsOf{logins: map[string]bool{}}
		s.pids[pid] = of
	}
	of.logins[login] = true
	of.seen = now
	select {
	case s.newsNow() <- struct{}{}:
	default:
	}
}

// of is the logins seen on a process (nil when none).
func (s *signIns) of(pid int) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	of := s.pids[pid]
	if of == nil {
		return nil
	}
	out := make([]string, 0, len(of.logins))
	for login := range of.logins {
		out = append(out, login)
	}
	return out
}

// keep forgets processes that serve no session now (once their sign-in is over a minute old, so a session smbstatus
// does not list yet is not forgotten).
func (s *signIns) keep(live map[int]bool, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for pid, of := range s.pids {
		if !live[pid] && now.Sub(of.seen) > time.Minute {
			delete(s.pids, pid)
		}
	}
}

// signedIn notes a line of smbd's output: a successful sign-in is the device's last use, and says which device the
// process serves.
func (d *Drive) signedIn(line string) {
	pid, login, ok := ParseAuthLine(line)
	if !ok {
		return
	}
	now := time.Now()
	d.signIns.add(pid, login, now)
	d.store.Touch(login, now)
}

// smbSessions lists the SMB sessions now.
func (d *Drive) smbSessions(ctx context.Context) ([]SMBSession, error) {
	raw, err := d.proc.Output(ctx, 20*time.Second, d.SmbstatusPath, "-s", d.Samba.Conf, "--json")
	if err != nil {
		return nil, err
	}
	return ParseSMBStatus(raw)
}

// sessionEnds says which SMB connections must end.
type sessionEnds struct {
	// People are uids whose every connection ends (the person was removed, or lost their Home or a shared folder).
	People map[int]bool
	// Devices are revoked logins, by the uid of their person: their connections end, and so does any connection of that
	// person Drive cannot tell the device of (it saw no sign-in line for it, say after Drive started again).
	Devices map[int]map[string]bool
}

// and is both.
func (e sessionEnds) and(more sessionEnds) sessionEnds {
	all := sessionEnds{People: map[int]bool{}, Devices: map[int]map[string]bool{}}
	for _, one := range []sessionEnds{e, more} {
		maps.Copy(all.People, one.People)
		for uid, logins := range one.Devices {
			if all.Devices[uid] == nil {
				all.Devices[uid] = map[string]bool{}
			}
			maps.Copy(all.Devices[uid], logins)
		}
	}
	return all
}

func (e sessionEnds) empty() bool { return len(e.People) == 0 && len(e.Devices) == 0 }

// ends says whether a session ends, given the logins seen signing in on its process.
func (e sessionEnds) ends(s SMBSession, logins []string) bool {
	if e.People[s.UID] {
		return true
	}
	revoked := e.Devices[s.UID]
	if revoked == nil {
		return false
	}
	if len(logins) == 0 {
		return true
	}
	for _, login := range logins {
		if revoked[login] {
			return true
		}
	}
	// A process Drive saw only other people's logins on is one whose pid came back for someone else: not known.
	prefixes := map[string]bool{}
	for login := range revoked {
		if i := strings.LastIndexByte(login, '~'); i > 0 {
			prefixes[login[:i+1]] = true
		}
	}
	for _, login := range logins {
		if i := strings.LastIndexByte(login, '~'); i > 0 && prefixes[login[:i+1]] {
			return false
		}
	}
	return true
}

// endSessions ends the SMB connections e names (a revoked device password stops working at once, not at its next
// sign-in), and waits until they have. Each smbd child serves one client connection, so ending it ends only that
// client; a client signed in with another password signs in again on its own. When Samba can't say which connections
// there are, they stay to be ended: watchSessions tries again, and so does the next call.
func (d *Drive) endSessions(ctx context.Context, e sessionEnds) error {
	d.endMu.Lock()
	defer d.endMu.Unlock()
	if e = d.toEnd.and(e); e.empty() {
		return nil
	}
	sessions, err := d.smbSessions(ctx)
	for try := 0; err != nil && try < 2 && pause(ctx, 500*time.Millisecond); try++ {
		sessions, err = d.smbSessions(ctx)
	}
	if err != nil {
		d.toEnd = e
		d.log.Warn("could not list SMB sessions to end; trying again in a minute", "error", err)
		return fmt.Errorf("SMB connections that must end could not be listed: %w", err)
	}
	d.toEnd = sessionEnds{}
	ending := map[int]bool{}
	for _, s := range sessions {
		if !e.ends(s, d.signIns.of(s.PID)) {
			continue
		}
		d.writers.cut(s.PID)
		if syscall.Kill(s.PID, syscall.SIGTERM) == nil {
			ending[s.PID] = true
		}
	}
	// One in the middle of a slow request (an app's file) does not hear it: it is ended all the same.
	for deadline := time.Now().Add(3 * time.Second); len(ending) > 0; {
		for pid := range ending {
			if !isSmbd(pid) {
				delete(ending, pid)
			} else if time.Now().After(deadline) || ctx.Err() != nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
				delete(ending, pid)
			}
		}
		if len(ending) > 0 {
			pause(ctx, 50*time.Millisecond)
		}
	}
	return nil
}

// isSmbd is whether a process is still one of smbd's (not gone, or a dead one not collected yet, or another's pid).
func isSmbd(pid int) bool {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	_, rest, _ := strings.Cut(string(raw), "(")
	name, state, _ := strings.Cut(rest, ") ")
	return strings.HasPrefix(name, "smbd") && !strings.HasPrefix(state, "Z")
}

// processStart is when a process started, in the kernel's ticks since boot ("" when there is none): a pid is used again.
func processStart(pid int) string {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return ""
	}
	// The name (field 2) may hold spaces and brackets: the fields after its last one, the start being field 22.
	fields := strings.Fields(string(raw[bytes.LastIndexByte(raw, ')')+1:]))
	if len(fields) < 20 {
		return ""
	}
	return fields[19]
}

// pause waits; false when ctx ended first.
func pause(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// watchSessions notes, once a minute, which devices are signed in over SMB (their last-used time).
func (d *Drive) watchSessions(ctx context.Context) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if !d.smbd.Running() {
			continue
		}
		_ = d.endSessions(ctx, sessionEnds{}) // (those an earlier try could not end)
		sessions, err := d.smbSessions(ctx)
		if err != nil {
			continue
		}
		now := time.Now()
		live := map[int]bool{}
		for _, s := range sessions {
			live[s.PID] = true
			for _, login := range d.signIns.of(s.PID) {
				d.store.Touch(login, now)
			}
		}
		d.signIns.keep(live, now)
		d.store.Flush()
	}
}
