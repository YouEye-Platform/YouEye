package wifi

import (
	"slices"
	"time"
)

// The list a person chooses from is refreshed while they look at it. A row
// they are about to press must not move, so a new scan is merged into the
// shown list by one rule, the same in both installers and in Settings
// (control-panel/src/lib/host-network/wifi-list.ts; testdata/merge.json holds
// the cases of both).

const (
	// ScanAgain is the pause between the end of one scan and the next.
	ScanAgain = 10 * time.Second
	// goneAfter is how many scans in a row a network may be missing from.
	goneAfter = 3
	maxShown  = 64
)

// List is the shown list. The zero value is empty.
type List struct {
	rows []listed
}

type listed struct {
	Network
	missed int
}

// Same says whether two entries are one network: known by name and security.
func (n Network) Same(other Network) bool {
	return n.SSID == other.SSID && n.Security == other.Security
}

// Networks are the rows in their order.
func (l *List) Networks() []Network {
	networks := make([]Network, 0, len(l.rows))
	for _, row := range l.rows {
		networks = append(networks, row.Network)
	}
	return networks
}

// Merge takes a new scan into the list. A known network keeps its row, a new
// one comes below, and one that is gone leaves after three scans without it;
// the chosen one never leaves, and is added when it left before it was chosen. A
// scan that failed or found nothing changes nothing.
func (l *List) Merge(scan Result, chosen Network) {
	if scan.State != "ready" || len(scan.Networks) == 0 {
		return
	}
	found := make(map[Network]Network, len(scan.Networks))
	for _, n := range scan.Networks {
		found[Network{SSID: n.SSID, Security: n.Security}] = n
	}
	rows := make([]listed, 0, len(l.rows)+len(found))
	for _, row := range l.rows {
		key := Network{SSID: row.SSID, Security: row.Security}
		if now, ok := found[key]; ok {
			row = listed{Network: now}
			delete(found, key)
		} else if row.missed++; row.missed >= goneAfter && !row.Same(chosen) {
			continue
		}
		rows = append(rows, row)
	}
	for _, n := range scan.Networks {
		key := Network{SSID: n.SSID, Security: n.Security}
		if _, ok := found[key]; ok && len(rows) < maxShown {
			rows = append(rows, listed{Network: n})
			delete(found, key)
		}
	}
	if chosen.SSID != "" && !slices.ContainsFunc(rows, func(row listed) bool { return row.Same(chosen) }) {
		rows = append(rows, listed{Network: chosen})
	}
	l.rows = rows
}
