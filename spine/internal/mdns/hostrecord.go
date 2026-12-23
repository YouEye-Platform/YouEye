package mdns

import (
	"bufio"
	"io"
	"strings"
	"time"
)

const (
	// A registration that failed, or ended after it was held, is tried again after a minute. A name another device
	// answers to is asked for less often: each try probes the network, and avahi-publish aborts on the clash.
	retryAfter = time.Minute
	clashRetry = 10 * time.Minute
	// Avahi decides within a few seconds. Windows discovery doesn't wait longer than this for the outcome, nor for
	// Avahi's own name.
	DecideWithin = 15 * time.Second
)

// HostRecord follows the registration of the box's name as a host (`<name>.local`): which name it is for, whether Avahi
// holds it, and when to try again. Another device can have the name, and can take it later.
type HostRecord struct {
	host, ip string
	since    time.Time // when this name was first wanted
	held     bool
	refused  bool
	next     time.Time
}

// Want sets the name and address to register; true when they changed, so a running registration must end. No name: none
// is needed (Drive isn't announced, or Avahi's own name is used).
func (r *HostRecord) Want(host, ip string, now time.Time) bool {
	if r.host == host && r.ip == ip {
		return false
	}
	*r = HostRecord{host: host, ip: ip, since: now}
	return true
}

// Due tells whether to start a registration now, when none runs.
func (r *HostRecord) Due(now time.Time) bool { return r.host != "" && !now.Before(r.next) }

// Held notes that Avahi answers for the name.
func (r *HostRecord) Held() { r.held, r.refused = true, false }

// Failed notes a registration that could not be started.
func (r *HostRecord) Failed(now time.Time) {
	r.held, r.refused, r.next = false, true, now.Add(retryAfter)
}

// Ended notes a registration that ended by itself: refused when it was never held, lost otherwise.
func (r *HostRecord) Ended(now time.Time) {
	wait := clashRetry
	if r.held {
		wait = retryAfter
	}
	r.held, r.refused, r.next = false, true, now.Add(wait)
}

// WindowsName is the computer name Windows is told: the box's name only while its address record is held (elsewhere it
// would lead to another computer), else Avahi's own name. Empty while that isn't decided: `own` is empty until Avahi
// has told its name.
func (r *HostRecord) WindowsName(own string, now time.Time) string {
	switch {
	case r.host == "" || r.refused:
		return own
	case r.held:
		return r.host
	case now.Sub(r.since) < DecideWithin:
		return ""
	}
	return own
}

// WatchPublish copies what avahi-publish says to `log` and calls `held` each time it holds the name.
func WatchPublish(input io.Reader, log io.Writer, held func()) {
	lines := bufio.NewScanner(input)
	for lines.Scan() {
		io.WriteString(log, lines.Text()+"\n")
		if strings.HasPrefix(lines.Text(), "Established under name ") {
			held()
		}
	}
}
