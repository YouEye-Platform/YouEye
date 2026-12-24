// Package networkchange switches an installed box between an automatic (DHCP)
// and a fixed IPv4 address: it applies the new setting, checks it with the
// boot network step, moves the box's services to the new address, and waits
// for the person to keep it. A failed check, a failed move, no Keep within the
// keep window, an Undo, or a box that restarted before Keep brings the
// previous setting back.
//
// The saved profile stays youeye.network-profile.v1 (the installer's record).
// The change has its own record, bootstrap/network-change.json
// (youeye.network-change.v1), with copies of the files an undo puts back
// beside it in bootstrap/network-change/: the profile, the network file and
// both last-good files. A private wifi.json.rollback survives older writers. network-status.json keeps
// its schema and phases (an older Spine reads it strictly).
package networkchange

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	Schema      = "youeye.network-change.v1"
	DefaultRoot = "/var/lib/youeye-state/bootstrap"
	// DefaultNetworkFile is the box's network file (bound from State at boot).
	DefaultNetworkFile = "/etc/systemd/network/20-youeye.network"
	// Unit is the transient systemd unit a change runs in: the Control Panel
	// restarts while the box's services move, so the change can't run in a
	// request.
	Unit = "youeye-network-change"
	// KeepWindow is how long a change waits for the person to keep it.
	KeepWindow = 5 * time.Minute

	recordName = "network-change.json"
	copiesName = "network-change"
	lockName   = "network-change.lock"
)

// The change's phases. kept, undone and failed are final.
const (
	PhaseApplying    = "applying"
	PhaseChecking    = "checking"
	PhaseMoving      = "moving"
	PhaseWaitingKeep = "waiting_keep"
	PhaseKept        = "kept"
	PhaseUndoing     = "undoing"
	PhaseUndone      = "undone"
	PhaseFailed      = "failed"
)

// Final says the phase is an end: nothing runs and nothing waits.
func Final(phase string) bool {
	return phase == PhaseKept || phase == PhaseUndone || phase == PhaseFailed
}

// IPv4 is a setting: dhcp, or static with address (a.b.c.d/nn), gateway and
// one DNS server.
type IPv4 struct {
	Mode    string `json:"mode"`
	Address string `json:"address,omitempty"`
	Gateway string `json:"gateway,omitempty"`
	DNS     string `json:"dns,omitempty"`
}

// Record is bootstrap/network-change.json.
type Record struct {
	Schema       string `json:"schema"`
	ID           string `json:"id"`
	Phase        string `json:"phase"`
	PreviousWiFi bool   `json:"previous_wifi,omitempty"`
	WiFi         bool   `json:"wifi,omitempty"`
	BothSlots    bool   `json:"wifi_both_slots,omitempty"`
	Requested    IPv4   `json:"requested"`
	Previous     IPv4   `json:"previous"`
	// PreviousAddress and NewAddress are the box's IPv4 before and after.
	PreviousAddress string `json:"previous_address,omitempty"`
	NewAddress      string `json:"new_address,omitempty"`
	// KeepOnPass: kept as soon as the checks and the move pass (no wait).
	KeepOnPass bool   `json:"keep_on_pass,omitempty"`
	KeepBy     string `json:"keep_by,omitempty"`
	// Decision is the person's answer while the change waits: keep or undo.
	Decision    string `json:"decision,omitempty"`
	ErrorCode   string `json:"error_code,omitempty"`
	Detail      string `json:"detail,omitempty"`
	RequestedBy string `json:"requested_by,omitempty"`
	StartedAt   string `json:"started_at"`
	UpdatedAt   string `json:"updated_at"`
	// AbsentFiles lists the previous files that did not exist: an undo
	// removes them instead of putting a copy back.
	AbsentFiles []string `json:"absent_files,omitempty"`
}

// View is the record as the API and the CLI show it (without the file list).
func (r Record) View() Record {
	r.AbsentFiles = nil
	return r
}

// Request is a change asked for through the API or the CLI.
type Request struct {
	WiFi *wifi.Credentials `json:"wifi,omitempty"`
	// The local console can choose another physical cable adapter.
	AdapterMAC string `json:"-"`
	IPv4       IPv4   `json:"ipv4"`
	// Keep: keep the setting once the checks pass, without waiting.
	Keep bool `json:"keep,omitempty"`
}

// FieldError is a refused input: Field names it (mode, address, gateway, dns).
type FieldError struct{ Field, Message string }

func (e *FieldError) Error() string { return e.Message }

// ConflictError is a refused change: Code is busy, update_pending, pending,
// unchanged, not_ready or nothing_pending.
type ConflictError struct{ Code, Message string }

func (e *ConflictError) Error() string { return e.Message }

// ErrPending refuses a System update while a change is unfinished.
var ErrPending = errors.New("A network change is waiting to be kept or undone")

// Manager runs changes. Its functions are the box's (cmd wires them); tests
// replace them.
type Manager struct {
	NewWiFi     func(wifi.Credentials) (wifi.Profile, error)
	Root        string
	NetworkFile string
	// Ports lists the box's network ports (default /sys/class/net).
	Ports string
	Now   func() time.Time
	// NetworkStep runs the boot network step (youeye boot network) on the saved
	// profile: nil when its checks pass. On a failure the step has already put
	// its previous network file and last-good profile back.
	NetworkStep func(context.Context) error
	// Migrate moves the box's services to the address in use now (the host-IP
	// migration: Pi-hole, the Control Panel, DNS rewrites, Names).
	Migrate func(context.Context) error
	// Address is the box's IPv4 address now ("" when it has none).
	Address func() string
	// Launch starts change-run for id in the transient unit.
	Launch func(id string) error
	// UnitRunning says the transient unit is active.
	UnitRunning func() bool
	// Busy refuses while a System update, a recovery or an independent copy
	// is unfinished (a *ConflictError or an error to show).
	Busy func() error
	// SetUp says the box's first deployment is complete.
	SetUp func() bool
	// Poll is how often a waiting change looks for Keep, Undo or its deadline.
	Poll time.Duration
	// Log writes one line to the journal.
	Log func(format string, args ...any)
}

func (m *Manager) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

func (m *Manager) logf(format string, args ...any) {
	if m.Log != nil {
		m.Log(format, args...)
	}
}

func (m *Manager) root() string {
	if m.Root == "" {
		return DefaultRoot
	}
	return m.Root
}

func (m *Manager) networkFile() string {
	if m.NetworkFile == "" {
		return DefaultNetworkFile
	}
	return m.NetworkFile
}

func (m *Manager) ports() string {
	if m.Ports == "" {
		return "/sys/class/net"
	}
	return m.Ports
}

// The files an undo puts back: the saved profile, the network file and both
// last-good files of the boot network step.
func (m *Manager) restoredFiles() map[string]string {
	root := m.root()
	return map[string]string{
		"profile.json":           filepath.Join(root, "network-profile.json"),
		"network.network":        m.networkFile(),
		"last-good.network":      filepath.Join(root, "network-last-good.network"),
		"last-good-profile.json": filepath.Join(root, "network-last-good-profile.json"),
	}
}

// RecordPath is bootstrap/network-change.json.
func RecordPath(root string) string { return filepath.Join(root, recordName) }

// ReadRecord reads the change record; a missing one is os.ErrNotExist.
func ReadRecord(root string) (Record, error) {
	var record Record
	raw, err := os.ReadFile(RecordPath(root))
	if err != nil {
		return record, err
	}
	if len(raw) > 1<<16 {
		return record, fmt.Errorf("network change record is too large")
	}
	if err := json.Unmarshal(raw, &record); err != nil {
		return record, fmt.Errorf("network change record is unreadable: %w", err)
	}
	if record.Schema != Schema {
		return record, fmt.Errorf("unsupported network change record %q", record.Schema)
	}
	return record, nil
}

// Pending says whether a change is unfinished (ErrPending), reading the record
// at root. A missing record is no change; an unreadable one refuses too.
func Pending(root string) error {
	record, err := ReadRecord(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !Final(record.Phase) {
		return ErrPending
	}
	return nil
}

// Hold refuses with ErrPending while a change at root is unfinished, and
// otherwise holds the change lock until release: a System update writes its
// journal while holding it, so a change can't start in between (Start checks
// for an update under the same lock).
func Hold(root string) (func(), error) {
	if _, err := os.Stat(root); errors.Is(err, os.ErrNotExist) {
		// No bootstrap folder (not an appliance): no change can exist.
		return func() {}, nil
	}
	release, err := (&Manager{Root: root}).lock()
	if err != nil {
		return nil, err
	}
	if err := Pending(root); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func (m *Manager) write(record Record) error {
	record.Schema = Schema
	record.UpdatedAt = m.now().UTC().Format(time.RFC3339)
	raw, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	if record.Phase == PhaseKept && (record.WiFi || record.PreviousWiFi) {
		if err := m.publishKeep(record.ID, raw); err != nil {
			return err
		}
	} else if err := atomicWrite(RecordPath(m.root()), raw, 0600); err != nil {
		return err
	}
	if record.Phase == PhaseKept {
		if err := forgetAnyPort(m.root()); err != nil {
			m.logf("network change %s: the free choice of the port could not be removed: %v", record.ID, err)
		}
	}
	if Final(record.Phase) {
		// The decision is already visible. A sync or cleanup failure must
		// not report that Keep failed. The guard retries before unlinking.
		if err := m.cleanTransport(true); err != nil {
			m.logf("Wi-Fi file cleanup failed after %s. Will retry during recovery: %v", record.Phase, err)
		}
	}
	return nil
}

// lock serialises every read-modify-write of the record (the API, the CLI and
// the running change).
func (m *Manager) lock() (func(), error) {
	if err := os.MkdirAll(m.root(), 0o700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(m.root(), lockName), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		file.Close()
		return nil, err
	}
	return func() { _ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN); _ = file.Close() }, nil
}

// update changes the record under the lock; change sees the current record.
func (m *Manager) update(id string, change func(*Record) error) (Record, error) {
	unlock, err := m.lock()
	if err != nil {
		return Record{}, err
	}
	defer unlock()
	record, err := ReadRecord(m.root())
	if err != nil {
		return record, err
	}
	if id != "" && record.ID != id {
		return record, fmt.Errorf("another network change owns the record")
	}
	if err := change(&record); err != nil {
		return record, err
	}
	return record, m.write(record)
}

// savedProfile reads the saved network profile as a document (so every key
// the installer wrote is kept) and its IPv4 setting.
func (m *Manager) savedProfile() (map[string]json.RawMessage, IPv4, error) {
	var setting IPv4
	raw, err := os.ReadFile(filepath.Join(m.root(), "network-profile.json"))
	if err != nil {
		return nil, setting, fmt.Errorf("read the saved network profile: %w", err)
	}
	var document map[string]json.RawMessage
	var profile struct {
		Schema string `json:"schema"`
		ID     string `json:"id"`
		Kind   string `json:"kind"`
		IPv4   struct {
			Mode    string   `json:"mode"`
			Address string   `json:"address"`
			Gateway string   `json:"gateway"`
			DNS     []string `json:"dns"`
		} `json:"ipv4"`
	}
	if json.Unmarshal(raw, &document) != nil || json.Unmarshal(raw, &profile) != nil || profile.Schema != "youeye.network-profile.v1" ||
		profile.ID != "primary" || profile.Kind != "ethernet" || (profile.IPv4.Mode != "dhcp" && profile.IPv4.Mode != "static") {
		return nil, setting, fmt.Errorf("the saved network profile is invalid")
	}
	setting.Mode = profile.IPv4.Mode
	if setting.Mode == "static" {
		setting.Address, setting.Gateway = profile.IPv4.Address, profile.IPv4.Gateway
		// A profile written with more than one DNS server (an older installer)
		// is never "the same" as a request, which has exactly one.
		setting.DNS = strings.Join(profile.IPv4.DNS, ",")
	}
	return document, setting, nil
}

// Validate checks a requested setting and returns it in its canonical form.
// The rules are the installer's (an address with its prefix, the gateway
// inside that subnet, exactly one DNS server) plus: prefix 8–30, the address
// neither the network's nor its broadcast address, nothing loopback,
// link-local, multicast or unspecified.
func Validate(setting IPv4) (IPv4, error) {
	switch setting.Mode {
	case "dhcp":
		return IPv4{Mode: "dhcp"}, nil
	case "static":
	default:
		return setting, &FieldError{"mode", "Choose automatic (dhcp) or a fixed address (static)."}
	}
	ip, subnet, err := net.ParseCIDR(strings.TrimSpace(setting.Address))
	if err != nil || ip.To4() == nil {
		return setting, &FieldError{"address", "Enter the address with its prefix, such as 192.168.1.50/24."}
	}
	ip = ip.To4()
	prefix, _ := subnet.Mask.Size()
	if prefix < 8 || prefix > 30 {
		return setting, &FieldError{"address", "The subnet prefix must be between 8 and 30 (255.0.0.0 to 255.255.255.252)."}
	}
	network, broadcast := subnet.IP.To4(), broadcastOf(subnet)
	if !usable(ip) || ip.Equal(network) || ip.Equal(broadcast) {
		return setting, &FieldError{"address", "This address can't be used for the box: pick one of your network's ordinary addresses."}
	}
	gateway := net.ParseIP(strings.TrimSpace(setting.Gateway)).To4()
	if gateway == nil {
		return setting, &FieldError{"gateway", "Enter the gateway's IPv4 address (usually your router), such as 192.168.1.1."}
	}
	if !subnet.Contains(gateway) || !usable(gateway) || gateway.Equal(network) || gateway.Equal(broadcast) {
		return setting, &FieldError{"gateway", "The gateway must be an address in the box's own subnet."}
	}
	if gateway.Equal(ip) {
		return setting, &FieldError{"gateway", "The gateway can't be the box's own address."}
	}
	dns := net.ParseIP(strings.TrimSpace(setting.DNS)).To4()
	if dns == nil || !usable(dns) {
		return setting, &FieldError{"dns", "Enter one DNS server's IPv4 address, such as your router's."}
	}
	return IPv4{Mode: "static", Address: fmt.Sprintf("%s/%d", ip, prefix), Gateway: gateway.String(), DNS: dns.String()}, nil
}

func usable(ip net.IP) bool {
	return ip.IsGlobalUnicast() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() && !ip.IsMulticast() && !ip.IsUnspecified() &&
		!ip.Equal(net.IPv4bcast)
}

func broadcastOf(subnet *net.IPNet) net.IP {
	ip := subnet.IP.To4()
	out := make(net.IP, 4)
	for i := range out {
		out[i] = ip[i] | ^subnet.Mask[i]
	}
	return out
}

func same(a, b IPv4) bool {
	if a.Mode != b.Mode {
		return false
	}
	if a.Mode == "dhcp" {
		return true
	}
	canonical, err := Validate(b)
	if err == nil {
		b = canonical
	}
	return a.Address == b.Address && a.Gateway == b.Gateway && a.DNS == b.DNS
}

func newID(now time.Time) string {
	random := make([]byte, 4)
	_, _ = rand.Read(random)
	return "netchange-" + now.UTC().Format("20060102T150405Z") + "-" + hex.EncodeToString(random)
}

// Start checks and saves a change and starts it in its own unit. A refusal
// creates nothing.
func (m *Manager) Start(request Request, requestedBy string) (Record, error) {
	var candidate *wifi.Profile
	if request.WiFi != nil {
		if m.NewWiFi == nil || request.IPv4.Mode != "dhcp" || request.Keep {
			return Record{}, &FieldError{"wifi", "Wi-Fi needs automatic addressing and confirmation on a supported System."}
		}
		p, err := m.NewWiFi(*request.WiFi)
		if err != nil {
			return Record{}, &FieldError{"wifi", err.Error()}
		}
		candidate = &p
	}
	setting, err := Validate(request.IPv4)
	if err != nil {
		return Record{}, err
	}
	unlock, err := m.lock()
	if err != nil {
		return Record{}, err
	}
	defer unlock()
	if requestedBy != "console" && m.SetUp != nil && !m.SetUp() {
		return Record{}, &ConflictError{"not_ready", "The box's first setup is not finished yet."}
	}
	current, err := ReadRecord(m.root())
	if err == nil && !Final(current.Phase) {
		return Record{}, &ConflictError{"pending", "Another network change is not finished yet: keep or undo it first."}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Record{}, &ConflictError{"pending", "The last network change's record is unreadable: " + err.Error()}
	}
	if err := m.reconcileTransport(current); err != nil {
		return Record{}, err
	}
	if m.Busy != nil {
		if err := m.Busy(); err != nil {
			var conflict *ConflictError
			if errors.As(err, &conflict) {
				return Record{}, err
			}
			return Record{}, &ConflictError{"busy", err.Error()}
		}
	}
	document, previous, err := m.savedProfile()
	if err != nil {
		return Record{}, &ConflictError{"not_ready", err.Error()}
	}
	_, wifiErr := os.Stat(filepath.Join(m.root(), wifi.ProfileName))
	if wifiErr != nil && !os.IsNotExist(wifiErr) {
		return Record{}, wifiErr
	}
	wasWiFi := wifiErr == nil && m.NewWiFi != nil
	if wasWiFi && request.Keep {
		return Record{}, &FieldError{"wifi", "Confirm the change of network with Keep."}
	}
	if request.AdapterMAC != "" {
		mac, err := net.ParseMAC(request.AdapterMAC)
		if err != nil || len(mac) != 6 || mac[0]&1 != 0 {
			return Record{}, &FieldError{"adapter", "Choose a wired adapter."}
		}
		document["adapter_mac"], _ = json.Marshal(mac.String())
	} else if candidate == nil && setting.Mode == "static" && AnyPort(m.root()) {
		// A fixed address belongs to one port: the one the box uses now.
		if mac := portInUse(m.networkFile(), m.ports()); mac != "" {
			document["adapter_mac"], _ = json.Marshal(mac)
		}
	}
	if !wasWiFi && candidate == nil && same(setting, previous) && requestedBy != "console" {
		return Record{}, &ConflictError{"unchanged", "The box already uses this setting."}
	}
	now := m.now()
	record := Record{Schema: Schema, PreviousWiFi: wasWiFi, ID: newID(now), Phase: PhaseApplying, Requested: setting, Previous: previous,
		KeepOnPass: request.Keep, RequestedBy: requestedBy, StartedAt: now.UTC().Format(time.RFC3339), UpdatedAt: now.UTC().Format(time.RFC3339)}
	if candidate != nil {
		record.WiFi = true
		record.BothSlots = wifi.BothSlots(context.Background())
	}
	if m.Address != nil {
		record.PreviousAddress = m.Address()
	}
	if record.AbsentFiles, err = m.copyPrevious(); err != nil {
		return Record{}, fmt.Errorf("keep a copy of the current network setting: %w", err)
	}
	if err := m.saveTransport(record); err != nil {
		return Record{}, err
	}
	if err := m.write(record); err != nil {
		return Record{}, errors.Join(err, m.cleanTransport(true))
	}
	if err := m.selectProfile(document, setting, candidate, wasWiFi); err != nil {
		if restoreErr := m.restorePrevious(record); restoreErr != nil {
			return record, restoreErr
		}
		record.Phase, record.ErrorCode, record.Detail = PhaseFailed, "save_failed", "The new setting could not be saved: "+err.Error()
		_ = m.write(record)
		return record, err
	}
	if m.Launch != nil {
		if err := m.Launch(record.ID); err != nil {
			if restoreErr := m.restorePrevious(record); restoreErr != nil {
				return record, restoreErr
			}
			record.Phase, record.ErrorCode, record.Detail = PhaseFailed, "launch_failed", "The change could not be started: "+err.Error()
			_ = m.write(record)
			return record, err
		}
	}
	m.logf("network change %s started: %s (was %s)", record.ID, describe(setting), describe(previous))
	return record, nil
}

func (m *Manager) selectProfile(document map[string]json.RawMessage, setting IPv4, p *wifi.Profile, wasWiFi bool) error {
	file := filepath.Join(m.root(), wifi.ProfileName)
	if p != nil {
		raw, err := json.Marshal(p)
		if err != nil {
			return err
		}
		return atomicWrite(file, raw, 0600)
	}
	if wasWiFi {
		if err := os.Remove(file); err != nil {
			return err
		}
	}
	return m.writeProfile(document, setting)
}

// RestoreBeforeDHCP prevents an interrupted candidate from taking the route
// even briefly. The normal startup guard finishes migration and the record.
func (m *Manager) RestoreBeforeDHCP() error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	if err := m.cleanTransport(false); err != nil {
		return err
	}
	record, err := ReadRecord(m.root())
	if os.IsNotExist(err) || err == nil && Final(record.Phase) {
		return m.reconcileTransport(record)
	}
	if err != nil {
		return err
	}
	if err := m.restorePrevious(record); err != nil {
		return err
	}
	// Before first deployment no service addresses need moving. The host-IP
	// guard waits for deployment, which itself waits for this change to end.
	if m.SetUp != nil && !m.SetUp() {
		record.Phase, record.ErrorCode, record.Detail = PhaseUndone, "interrupted", Reason("interrupted")
		return m.write(record)
	}
	return nil
}

func describe(setting IPv4) string {
	if setting.Mode == "dhcp" {
		return "automatic address (DHCP)"
	}
	return fmt.Sprintf("fixed address %s, gateway %s, DNS %s", setting.Address, setting.Gateway, setting.DNS)
}

// copyPrevious keeps the files an undo puts back (absent ones listed).
func (m *Manager) copyPrevious() ([]string, error) {
	dir := filepath.Join(m.root(), copiesName)
	if err := os.RemoveAll(dir); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	var absent []string
	for name, path := range m.restoredFiles() {
		raw, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) {
			absent = append(absent, name)
			continue
		}
		if err != nil {
			return nil, err
		}
		if err := atomicWrite(filepath.Join(dir, name), raw, 0o600); err != nil {
			return nil, err
		}
	}
	return absent, nil
}

// restorePrevious puts the previous files back (and removes those that
// did not exist). The network file keeps its own mode (0644).
func (m *Manager) restorePrevious(record Record) error {
	if err := m.restoreTransport(record); err != nil {
		return err
	}
	dir := filepath.Join(m.root(), copiesName)
	absent := map[string]bool{}
	for _, name := range record.AbsentFiles {
		absent[name] = true
	}
	var failed []string
	for name, path := range m.restoredFiles() {
		if absent[name] {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				failed = append(failed, name)
			}
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		mode := os.FileMode(0o600)
		if name == "network.network" {
			mode = 0o644
		}
		if err != nil || atomicWrite(path, raw, mode) != nil {
			failed = append(failed, name)
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("could not put back %s", strings.Join(failed, ", "))
	}
	return nil
}

func (m *Manager) writeProfile(document map[string]json.RawMessage, setting IPv4) error {
	ipv4 := map[string]any{"mode": setting.Mode}
	if setting.Mode == "static" {
		ipv4["address"], ipv4["gateway"], ipv4["dns"] = setting.Address, setting.Gateway, []string{setting.DNS}
	}
	raw, err := json.Marshal(ipv4)
	if err != nil {
		return err
	}
	document["ipv4"] = raw
	out, err := json.MarshalIndent(document, "", "  ")
	if err != nil {
		return err
	}
	return atomicWrite(filepath.Join(m.root(), "network-profile.json"), append(out, '\n'), 0o600)
}

// stepFailure reads the boot network step's error code and detail.
func (m *Manager) stepFailure() (string, string) {
	statusPath := "network-status.json"
	if _, err := os.Stat(filepath.Join(m.root(), wifi.ProfileName)); m.NewWiFi != nil && err == nil {
		statusPath = "wifi-status.json"
	}
	raw, err := os.ReadFile(filepath.Join(m.root(), statusPath))
	var status struct {
		ErrorCode string `json:"error_code"`
	}
	if err != nil || json.Unmarshal(raw, &status) != nil || status.ErrorCode == "" {
		return "check_failed", "The box could not use the new setting."
	}
	return status.ErrorCode, Reason(status.ErrorCode)
}

// Reason is a plain sentence for a change's error code.
func Reason(code string) string {
	switch code {
	case "wifi_failed":
		return "Could not join Wi-Fi. Check the wireless switch, password, signal and router."
	case "link_down":
		return "The box's network cable had no link with the new setting."
	case "address_unavailable":
		return "The box got no usable address with the new setting: the address is already used by another device, or no DHCP server answered."
	case "route_unavailable":
		return "The box could not reach its gateway with the new setting."
	case "dns_unavailable":
		return "The DNS server did not answer with the new setting."
	case "clock_unusable":
		return "The box's clock is wrong, so it could not check the new setting."
	case "source_unavailable", "source_invalid":
		return "The box could not reach the internet with the new setting."
	case "invalid_profile", "no_adapter":
		return "The new setting could not be applied to the box's wired adapter."
	case "move_failed":
		return "The box's services could not move to the new address."
	case "not_kept":
		return "Nobody pressed Keep within 5 minutes."
	case "undo_requested":
		return "The change was undone on request."
	case "interrupted":
		return "The box restarted (or the change stopped) before the change was kept."
	}
	return "The box could not use the new setting."
}

// Run is change-run: it checks the saved new setting, moves the box's
// services, and waits for Keep. Started by Start (or by Undo when the unit is
// gone) in the transient unit.
func (m *Manager) Run(ctx context.Context, id string) error {
	record, err := m.update(id, func(*Record) error { return nil })
	if err != nil {
		return err
	}
	switch {
	case record.Phase == PhaseWaitingKeep || record.Phase == PhaseUndoing:
		// Started again to undo (or to go on waiting).
		return m.wait(ctx, id)
	case record.Phase != PhaseApplying:
		return fmt.Errorf("network change %s is %s; nothing to run", id, record.Phase)
	}
	if _, err = m.update(id, func(r *Record) error { return advance(r, PhaseApplying, PhaseChecking) }); err != nil {
		return err
	}
	m.logf("network change %s: checking the new setting", id)
	if err := m.NetworkStep(ctx); err != nil {
		code, detail := m.stepFailure()
		m.logf("network change %s: the check failed (%s: %v); putting the previous setting back", id, code, err)
		if _, err := m.update(id, func(r *Record) error {
			if err := advance(r, PhaseChecking, PhaseUndoing); err != nil {
				return err
			}
			r.ErrorCode, r.Detail = code, detail
			return nil
		}); err != nil {
			return err
		}
		if err := m.putBack(ctx, record); err != nil {
			// Still undoing (pending): the host-IP guard puts the files back.
			return err
		}
		_, err = m.update(id, func(r *Record) error {
			if err := advance(r, PhaseUndoing, PhaseFailed); err != nil {
				return err
			}
			if m.Address != nil {
				r.NewAddress = ""
			}
			return nil
		})
		return err
	}
	record, err = m.update(id, func(r *Record) error {
		if err := advance(r, PhaseChecking, PhaseMoving); err != nil {
			return err
		}
		if m.Address != nil {
			r.NewAddress = m.Address()
		}
		return nil
	})
	if err != nil {
		return err
	}
	m.logf("network change %s: the new setting works (address %s); moving the box's services", id, record.NewAddress)
	if err := m.Migrate(ctx); err != nil {
		m.logf("network change %s: the move failed: %v", id, err)
		return m.undo(ctx, id, "move_failed", Reason("move_failed")+" ("+err.Error()+")")
	}
	record, err = m.update(id, func(r *Record) error {
		if r.KeepOnPass {
			if err := advance(r, PhaseMoving, PhaseKept); err != nil {
				return err
			}
			r.Decision = "keep"
			return nil
		}
		if err := advance(r, PhaseMoving, PhaseWaitingKeep); err != nil {
			return err
		}
		r.KeepBy = m.now().Add(KeepWindow).UTC().Format(time.RFC3339)
		return nil
	})
	if err != nil {
		return err
	}
	if record.Phase == PhaseKept {
		m.logf("network change %s: kept", id)
		return nil
	}
	m.logf("network change %s: waiting for Keep until %s", id, record.KeepBy)
	return m.wait(ctx, id)
}

// wait waits for Keep, Undo or the deadline.
func (m *Manager) wait(ctx context.Context, id string) error {
	poll := m.Poll
	if poll <= 0 {
		poll = time.Second
	}
	for {
		var reason, detail string
		record, err := m.update(id, func(r *Record) error {
			switch {
			case Final(r.Phase):
			case r.Phase == PhaseUndoing:
				reason, detail = r.ErrorCode, r.Detail
			case r.Decision == "undo":
				reason = "undo_requested"
			case r.Phase == PhaseWaitingKeep && !m.now().Before(parseTime(r.KeepBy)):
				reason = "not_kept"
			}
			return nil
		})
		if err != nil {
			return err
		}
		if Final(record.Phase) {
			m.logf("network change %s: %s", id, record.Phase)
			return nil
		}
		if reason != "" {
			if detail == "" {
				detail = Reason(reason)
			}
			return m.undo(ctx, id, reason, detail)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(poll):
		}
	}
}

func parseTime(value string) time.Time {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return time.Time{}
	}
	return parsed
}

// undo puts the previous setting back: first the four files, then the boot
// network step and the move, so a check that fails during the undo still
// leaves the previous setting (never the new one).
func (m *Manager) undo(ctx context.Context, id, code, detail string) error {
	record, err := m.update(id, func(r *Record) error {
		if Final(r.Phase) {
			return errPhaseChanged
		}
		r.Phase, r.ErrorCode, r.Detail = PhaseUndoing, code, detail
		return nil
	})
	if errors.Is(err, errPhaseChanged) {
		return nil
	}
	if err != nil {
		return err
	}
	return m.finishUndo(ctx, record)
}

func (m *Manager) finishUndo(ctx context.Context, record Record) error {
	m.logf("network change %s: undoing (%s)", record.ID, record.ErrorCode)
	if err := m.putBack(ctx, record); err != nil {
		// The previous files are not all back: the change stays undoing (so
		// pending, and updates stay refused) and the host-IP guard tries again.
		return err
	}
	_, err := m.update(record.ID, func(r *Record) error {
		if err := advance(r, PhaseUndoing, PhaseUndone); err != nil {
			return err
		}
		if m.Address != nil {
			r.NewAddress = m.Address()
		}
		return nil
	})
	if err == nil {
		m.logf("network change %s: undone; the previous setting is back", record.ID)
	}
	return err
}

// putBack restores the previous files, applies them and moves the services to
// the address now in use. Only a failure to put the files back is returned (the
// change stays pending); the others are logged: the files are back, and the
// next boot or the host-IP guard applies them.
func (m *Manager) putBack(ctx context.Context, record Record) error {
	if err := m.restorePrevious(record); err != nil {
		m.logf("network change %s: the previous setting could not be put back: %v (tried again by the host-IP guard)", record.ID, err)
		return err
	}
	if err := m.NetworkStep(ctx); err != nil {
		m.logf("network change %s: the previous setting's check failed too: %v", record.ID, err)
	}
	if err := m.Migrate(ctx); err != nil {
		m.logf("network change %s: moving the services back failed: %v (the host-IP guard tries again)", record.ID, err)
	}
	return nil
}

// Keep keeps a change that waits for it.
func (m *Manager) Keep() (Record, error) {
	return m.update("", func(r *Record) error {
		if r.Phase != PhaseWaitingKeep || r.Decision == "undo" || !m.now().Before(parseTime(r.KeepBy)) {
			return &ConflictError{"nothing_pending", "No network change is waiting to be kept."}
		}
		r.Phase, r.Decision, r.ErrorCode, r.Detail = PhaseKept, "keep", "", ""
		return nil
	})
}

// Undo asks a waiting change to put the previous setting back. When its unit
// is gone (it should never be while a change waits), a new one does it.
func (m *Manager) Undo() (Record, error) {
	record, err := m.update("", func(r *Record) error {
		if r.Phase != PhaseWaitingKeep {
			return &ConflictError{"nothing_pending", "No network change is waiting to be kept or undone."}
		}
		r.Decision = "undo"
		// Launched under the change lock: the guard decides under it too, so it
		// never takes this change for an interrupted one while its unit starts.
		if m.UnitRunning != nil && !m.UnitRunning() && m.Launch != nil {
			return m.Launch(r.ID)
		}
		return nil
	})
	if errors.Is(err, os.ErrNotExist) {
		return record, &ConflictError{"nothing_pending", "No network change is waiting to be kept or undone."}
	}
	return record, err
}

var errNotInterrupted = errors.New("network change not interrupted")

// errPhaseChanged is a change whose phase another owner moved on (the guard
// undid it, or it was kept): this owner stops.
var errPhaseChanged = errors.New("the network change moved on")

// advance moves r from the phase this owner expects to the next one.
func advance(r *Record, from, to string) error {
	if r.Phase != from {
		return fmt.Errorf("%w: it is %s, not %s", errPhaseChanged, r.Phase, from)
	}
	r.Phase = to
	return nil
}

// RecoverAtStart undoes a change that a power cut, a crash or a stopped unit
// left unfinished (its unit is not running): the previous setting comes back.
// Spine runs it at start and with its 5-minute host-IP guard. It decides under
// the change lock, so a change that is just starting (its unit not launched
// yet) is never taken for an interrupted one.
func (m *Manager) RecoverAtStart(ctx context.Context) error {
	if err := m.recoverTransport(); err != nil {
		return err
	}
	record, err := m.update("", func(r *Record) error {
		if Final(r.Phase) || (m.UnitRunning != nil && m.UnitRunning()) {
			return errNotInterrupted
		}
		m.logf("network change %s was %s and its unit is gone; putting the previous setting back", r.ID, r.Phase)
		if r.Phase != PhaseUndoing || r.ErrorCode == "" {
			r.ErrorCode, r.Detail = "interrupted", Reason("interrupted")
		}
		r.Phase = PhaseUndoing
		return nil
	})
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, errNotInterrupted) {
		return nil
	}
	if err != nil {
		return err
	}
	return m.finishUndo(ctx, record)
}

func atomicWrite(path string, raw []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	if handle, err := os.Open(dir); err == nil {
		_ = handle.Sync()
		handle.Close()
	}
	return nil
}
