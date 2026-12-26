package installer

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"golang.org/x/sys/unix"
	"gopkg.in/yaml.v3"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
	"github.com/youeye-platform/YouEye/releasecache"
)

type consoleTick time.Time
type consoleCommandFinished struct{ err error }

type applianceConsoleSnapshot struct {
	// Release is the installed release's version (the committed receipt's);
	// Installing says it is the version being installed (no receipt yet).
	Release    string
	Installing bool
	Slot       string
	Stage      string
	Detail     string
	// Title goes with Detail where the first start has its own words: what it
	// waits for (Waiting), or why it stopped. Waiting is no failure; it goes on
	// by itself.
	Title               string
	Waiting             bool
	HasRadio            bool
	NetworkPhase        string
	NetworkDetail       string
	IPv4Address         string
	Domain              string
	ConsoleRootPassword bool
	ConsolePasswordSSH  bool
	// ConsoleUnclaimed: the record was read and holds no admin who can sign
	// in, so there is nobody to protect network setup from yet.
	ConsoleUnclaimed bool
	OwnerResetCode   string
	OverlayArtifact  string
	OverlayCommit    string
	Complete         bool
	// LocalName is the mDNS name Avahi publishes now (youeye.local, or
	// youeye-2.local … when another box has the name).
	LocalName string
	// CAFingerprint is the box CA root's SHA-256, to compare with what the
	// setup page offers for download.
	CAFingerprint string
	// ScreenOffAfter is the console-access record's screen setting in minutes
	// (0 never, 10 when the record has none).
	ScreenOffAfter int
	// NetworkChangeKeepBy is set while a network change waits to be kept.
	NetworkChangeKeepBy time.Time
	// SiteName is the box's own name, as the household gave it.
	SiteName string
	// SetupUnfinished: the settings say that setup is not finished. It stays
	// so after the first account exists, until the last step.
	SetupUnfinished bool
	// AtWork: a System update, a backup or a restore is at work, which may stop
	// the dashboard.
	AtWork bool
	// Attention is what the box's screen itself found wrong (consoleStart…);
	// this text console leaves it empty.
	Attention string
}

// InSetup says that the box still waits for someone to finish its setup.
func (snapshot applianceConsoleSnapshot) InSetup() bool {
	return snapshot.ConsoleUnclaimed || snapshot.SetupUnfinished
}

// NetworkChangeWaiting says a network change waits for the person to keep it.
func (snapshot applianceConsoleSnapshot) NetworkChangeWaiting() bool {
	return !snapshot.NetworkChangeKeepBy.IsZero()
}

type applianceConsoleModel struct {
	kind     string
	snapshot applianceConsoleSnapshot
	err      string
	// width and height are the console's size, once the terminal told it.
	width, height int

	// The box's own screen (physical console only; nil elsewhere and in tests
	// that don't set one): whether this console turned it off, when the off
	// timer last started, the VT shown and this console's own VT.
	screen          consoleScreen
	blanked         bool
	blanks          int
	idleSince       time.Time
	activeVT, ownVT int
	// lid says whether this is a shut laptop whose own screen is the only one
	// (nil: no lid); lidDark: that turned the screen off.
	lid     func(off bool) bool
	lidDark bool
	// running: a console command (network setup) has the terminal.
	running bool
	now     func() time.Time
}

func newApplianceConsoleModel(kind string, screen consoleScreen, ownVT int) applianceConsoleModel {
	model := applianceConsoleModel{kind: kind, snapshot: readApplianceConsoleSnapshot(), ownVT: ownVT, activeVT: ownVT}
	if kind == "physical" && screen != nil {
		model.screen = screen
		// A console that stopped while the screen was off (a crash, a
		// restart) must not leave it off: systemd restarts it in 2 s.
		_ = screen.Unblank()
		model.lid = newLaptopLid().dark
		model, _, _ = model.lidCheck()
	}
	model.idleSince = model.clock()
	return model
}

func (model applianceConsoleModel) Init() tea.Cmd {
	if model.blanked {
		// A shut lid: its opening is seen soon, too.
		return tea.Batch(applianceConsoleTick(), consoleScreenTick(model.blanks))
	}
	return applianceConsoleTick()
}

func applianceConsoleTick() tea.Cmd {
	return tea.Tick(2*time.Second, func(value time.Time) tea.Msg { return consoleTick(value) })
}

func (model applianceConsoleModel) Update(message tea.Msg) (tea.Model, tea.Cmd) {
	switch value := message.(type) {
	case tea.WindowSizeMsg:
		model.width, model.height = value.Width, value.Height
		return model, nil
	case consoleTick:
		previous := model.snapshot
		model.snapshot = readApplianceConsoleSnapshot()
		model, command := model.screenCheck(previous)
		return model, tea.Batch(applianceConsoleTick(), command)
	case screenTick:
		// Only while the screen is off: a switch to another VT shows that VT,
		// not a black screen.
		if !model.blanked || value.blank != model.blanks {
			return model, nil
		}
		model, _ = model.screenCheck(model.snapshot)
		if model.blanked {
			return model, consoleScreenTick(model.blanks)
		}
		return model, nil
	case consoleCommandFinished:
		model.running = false
		if value.err != nil {
			model.err = safeConsoleText(value.err.Error(), 160)
		} else {
			model.err = ""
		}
		model.snapshot = readApplianceConsoleSnapshot()
		model.idleSince = model.clock()
		// The existing snapshot tick survives ExecProcess; scheduling another
		// here would multiply the polling loops after each console command.
		return model, nil
	case tea.KeyMsg:
		model, action, command := model.pressed(value.String())
		switch action {
		case consoleNetworkFree:
			return model, applianceConsoleDirectProcess("network")
		case consoleNetworkWithPassword:
			return model, applianceConsoleAuthenticatedProcess("network")
		}
		return model, command
	}
	return model, nil
}

// consoleAction is what a key asks of the program around the console.
type consoleAction int

const (
	consoleNothing consoleAction = iota
	consoleNetworkFree
	consoleNetworkWithPassword
)

// networkSetup is what N does now.
func (model applianceConsoleModel) networkSetup() consoleAction {
	switch {
	case model.snapshot.ConsoleRootPassword:
		return consoleNetworkWithPassword
	case model.snapshot.ConsoleUnclaimed:
		// Before an admin exists, whoever is at the box could claim it
		// anyway; a broken network must not force a reinstall.
		return consoleNetworkFree
	}
	return consoleNothing
}

// pressed handles one key, the same on the text console and on the drawn
// screen. The command only matters to the text console's own loop.
func (model applianceConsoleModel) pressed(key string) (applianceConsoleModel, consoleAction, tea.Cmd) {
	if model.lidDark {
		// Only the lid turns the screen on, and nobody sees what a key does.
		return model, consoleNothing, nil
	}
	if model.blanked {
		// The key that wakes the screen does nothing else: a wake on N
		// never opens network setup.
		return model.screenOn(), consoleNothing, nil
	}
	model.idleSince = model.clock()
	switch key {
	case "n", "N":
		action := model.networkSetup()
		model.running = action != consoleNothing
		return model, action, nil
	case "s", "S":
		if model.kind == "physical" {
			model, command := model.screenOff()
			return model, consoleNothing, command
		}
	}
	// Anything else does nothing, Ctrl+C included: this console is a supervised
	// appliance surface, and the local recovery path stays available.
	return model, consoleNothing, nil
}

func applianceConsoleDirectProcess(command string) tea.Cmd {
	executable, err := os.Executable()
	if err != nil {
		executable = "/usr/local/bin/youeye-installer"
	}
	return tea.ExecProcess(exec.Command(executable, command), func(err error) tea.Msg { return consoleCommandFinished{err: err} })
}

func applianceConsoleAuthenticatedProcess(command string) tea.Cmd {
	cmd, err := applianceConsoleAuthenticatedCommand(command)
	if err != nil {
		return func() tea.Msg { return consoleCommandFinished{err: err} }
	}
	return tea.ExecProcess(cmd, func(err error) tea.Msg { return consoleCommandFinished{err: err} })
}

func applianceConsoleAuthenticatedCommand(command string) (*exec.Cmd, error) {
	if command != "network" {
		return nil, fmt.Errorf("unsupported authenticated console command")
	}
	executable, err := os.Executable()
	if err != nil {
		executable = "/usr/local/bin/youeye-installer"
	}
	account, err := user.Lookup("nobody")
	if err != nil {
		return nil, fmt.Errorf("prepare authenticated console: %w", err)
	}
	uid, uidErr := strconv.ParseUint(account.Uid, 10, 32)
	gid, gidErr := strconv.ParseUint(account.Gid, 10, 32)
	if uidErr != nil || gidErr != nil {
		return nil, fmt.Errorf("prepare authenticated console identity")
	}
	return applianceConsoleSUCommand("exec "+shellQuote(executable)+" "+shellQuote(command), uint32(uid), uint32(gid)), nil
}

func applianceConsoleSUCommand(rootCommand string, uid, gid uint32) *exec.Cmd {
	args := []string{"-", "root"}
	if rootCommand != "" {
		args = append(args, "-c", rootCommand)
	}
	cmd := exec.Command("/bin/su", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{gid}}}
	cmd.Stderr = os.Stdout
	return cmd
}

// What both of the box's screens say between the first account and the end of
// setup.
const (
	setupUnfinishedTitle  = "Setup is not finished"
	setupUnfinishedDetail = "Scan the code, or open the address, and sign in to go on."
)

// consoleQRGap is the space between the QR code and the text beside it.
const consoleQRGap = "   "

// consoleWordmark is the YouEye wordmark from the YouEye logo kit (its 48 px
// terminal wordmark, byte for byte): half blocks the Linux console font has.
//
//go:embed youeye-wordmark.txt
var consoleWordmark string

func consoleWordmarkLines() []string {
	return strings.Split(strings.TrimRight(consoleWordmark, "\n"), "\n")
}

// consoleLayout is one way to lay the console out; View takes the first that
// fits the screen. logo: the wordmark (else the one-line "YouEye"); side: the
// details beside the QR code; gaps: blank lines between the groups.
type consoleLayout struct{ logo, side, gaps bool }

func (model applianceConsoleModel) View() string {
	var layouts []consoleLayout
	if model.consoleQR() == "" {
		layouts = []consoleLayout{{logo: true, gaps: true}, {gaps: true}, {}}
	} else {
		// The QR code takes the logo's place.
		layouts = []consoleLayout{{gaps: true}, {side: true, gaps: true}, {side: true}}
	}
	view := ""
	for _, layout := range layouts {
		view = model.render(layout)
		if model.height <= 0 || lipgloss.Height(view) <= model.height {
			break
		}
	}
	if model.width > 0 && model.height > 0 {
		// One left-aligned column, centred as a block: Place alone centres each
		// line on its own, which breaks the label column apart.
		view = lipgloss.NewStyle().Width(lipgloss.Width(view)).Align(lipgloss.Left).Render(view)
		return lipgloss.Place(model.width, model.height, lipgloss.Center, lipgloss.Center, view)
	}
	return view
}

// consoleQR is the QR code of the box's address while someone has to open it
// (until setup is finished), else "".
func (model applianceConsoleModel) consoleQR() string {
	snapshot := model.snapshot
	if snapshot.IPv4Address != "" && (!snapshot.Complete || snapshot.InSetup()) {
		// The IP always works on phones (.local often doesn't on Android).
		return consoleQRCode("http://" + snapshot.IPv4Address)
	}
	return ""
}

func (model applianceConsoleModel) render(layout consoleLayout) string {
	snapshot := model.snapshot
	status, statusStyle := "Installing YouEye…", theme.Title
	if !snapshot.Complete && snapshot.Title != "" {
		status = snapshot.Title
	}
	if consoleNeedsAttention(snapshot) {
		status, statusStyle = "Needs attention", theme.Danger
		if !snapshot.Complete && snapshot.Stage == "needs_attention" && snapshot.Title != "" {
			status = snapshot.Title
		}
	} else if snapshot.Complete && snapshot.SetupUnfinished && !snapshot.ConsoleUnclaimed {
		status = setupUnfinishedTitle
	} else if snapshot.Complete {
		status, statusStyle = "Ready", theme.Done
	}
	address := snapshot.IPv4Address
	if address == "" {
		address = "waiting for IPv4"
	}
	localName := valueOr(snapshot.LocalName, "youeye.local")
	setup := ""
	switch {
	case snapshot.IPv4Address == "":
		setup = "Setup       waiting for IPv4"
	case !snapshot.Complete:
		setup = fmt.Sprintf("Watch at    http://%s or http://%s", localName, snapshot.IPv4Address)
	case snapshot.InSetup():
		setup = fmt.Sprintf("Set up at   http://%s or http://%s", localName, snapshot.IPv4Address)
	default:
		setup = fmt.Sprintf("Setup       https://%s", address)
	}
	// The box CA's fingerprint, to compare with what the setup page offers:
	// two lines in the full layout, four of eight bytes beside the QR code.
	var fingerprint []string
	if snapshot.CAFingerprint != "" && (!snapshot.Complete || snapshot.InSetup()) && len(snapshot.CAFingerprint) == 95 {
		fingerprint = []string{snapshot.CAFingerprint[:47], snapshot.CAFingerprint[48:]}
	}
	code := model.consoleQR()

	head := []string{}
	if layout.logo && code == "" {
		for _, line := range consoleWordmarkLines() {
			head = append(head, theme.Key.Render(line))
		}
		head = append(head, "")
	} else {
		head = append(head, theme.Key.Render("YouEye"), "")
	}
	head = append(head, statusStyle.Render(status))
	if !snapshot.Complete && snapshot.Detail != "" && (snapshot.Stage != "needs_attention" || snapshot.Title != "") {
		head = append(head, wrapText(snapshot.Detail, 72)...)
	}
	if status == setupUnfinishedTitle && snapshot.IPv4Address != "" {
		head = append(head, setupUnfinishedDetail)
	}
	head = append(head, "", setup)

	info := []string{
		"System      " + consoleSystemLine(snapshot),
		fmt.Sprintf("Network     %s", valueOr(snapshot.NetworkPhase, "starting")),
	}
	if snapshot.OverlayArtifact != "" {
		commit := snapshot.OverlayCommit
		if len(commit) > 12 {
			commit = commit[:12]
		}
		info = append(info, theme.Caution.Render(fmt.Sprintf("Development unsigned Installer %s · %s", commit, snapshot.OverlayArtifact)))
	}
	if snapshot.Domain != "" {
		info = append(info, fmt.Sprintf("Server      https://%s/", snapshot.Domain))
	}
	if snapshot.NetworkDetail != "" {
		info = append(info, "             "+safeConsoleText(snapshot.NetworkDetail, 140))
	}
	info = append(info, "Console     Admins sign in on Ctrl+Alt+F2")
	if snapshot.ConsolePasswordSSH {
		info = append(info, "            Password SSH on (local network)")
	}

	tail := []string{}
	if snapshot.NetworkChangeWaiting() {
		left := snapshot.NetworkChangeKeepBy.Sub(model.clock()).Round(time.Second)
		if left < 0 {
			left = 0
		}
		tail = append(tail, theme.Caution.Render(fmt.Sprintf("Network change: keep it in Settings or with youeye network keep within %d:%02d",
			int(left.Minutes()), int(left.Seconds())%60)), "")
	}
	if snapshot.OwnerResetCode != "" {
		// The reset page answers only on the box's own address (not its name).
		box := snapshot.IPv4Address
		tail = append(tail,
			theme.Key.Render("Owner password reset code: "+snapshot.OwnerResetCode),
			fmt.Sprintf("Open https://%s/settings/reset-owner and enter it.", valueOr(box, "<this box's IP address>")),
			"The code is valid 24 hours, once.", "")
	}
	networkTitle := "Configure and test wired network"
	if snapshot.HasRadio {
		networkTitle = "Configure Wi-Fi or Ethernet"
	}
	if snapshot.ConsoleUnclaimed && !snapshot.ConsoleRootPassword {
		tail = append(tail, theme.Key.Render("N")+"  "+networkTitle+" (until the box has an admin)")
	} else if snapshot.ConsoleRootPassword {
		tail = append(tail, theme.Key.Render("N")+"  "+networkTitle+" (root password required)")
	} else {
		tail = append(tail, "Net setup   on Ctrl+Alt+F2: sudo youeye-installer network")
	}
	if model.kind == "physical" && model.screen != nil {
		tail = append(tail, theme.Key.Render("S")+"  Screen off (any key turns it back on)")
	}
	tail = append(tail, "", theme.Dim.Render("Recovery: hold Space while the box starts, then choose YouEye Recovery"))
	if model.err != "" {
		tail = append(tail, "", theme.Danger.Render(strings.Join(wrapText(model.err, 72), "\n")))
	}

	var rows []string
	if code == "" || !layout.side {
		// The full layout: everything in one column, the QR code under the
		// addresses it opens.
		rows = append(rows, head...)
		if len(fingerprint) == 2 {
			rows = append(rows,
				theme.Dim.Render("Box CA      SHA-256")+" "+fingerprint[0],
				"                    "+fingerprint[1])
		}
		if code != "" {
			rows = append(rows, "", code, "")
		} else {
			rows = append(rows, "")
		}
		rows = append(rows, info...)
		rows = append(rows, "")
		rows = append(rows, tail...)
	} else {
		// A console too short for that (80×24) puts the fingerprint and the
		// box's details beside the QR code instead.
		side := consoleQRSide(fingerprint, info, model.width-lipgloss.Width(code)-len(consoleQRGap)-2)
		rows = append(rows, head...)
		rows = append(rows, "", lipgloss.JoinHorizontal(lipgloss.Top, code, consoleQRGap, side), "")
		rows = append(rows, tail...)
	}
	if !layout.gaps {
		// The last resort on a short screen: no blank lines between groups.
		kept := rows[:0]
		for _, row := range rows {
			if row != "" {
				kept = append(kept, row)
			}
		}
		rows = kept
	}
	return strings.Join(rows, "\n")
}

// consoleQRSide is the column beside the QR code: the CA fingerprint in four
// lines of eight bytes, then the box's details, long ones wrapped under their
// value.
func consoleQRSide(fingerprint, info []string, width int) string {
	rows := []string{}
	if len(fingerprint) == 2 {
		all := fingerprint[0] + ":" + fingerprint[1]
		rows = append(rows, theme.Dim.Render("Box CA      SHA-256"))
		for start := 0; start+23 <= len(all); start += 24 {
			rows = append(rows, "            "+all[start:start+23])
		}
		rows = append(rows, "")
	}
	for _, row := range info {
		if width < 24 || lipgloss.Width(row) <= width {
			rows = append(rows, row)
			continue
		}
		indent := len(row) - len(strings.TrimLeft(row, " "))
		if indent == 0 {
			indent = 12
		}
		lines := wrapText(row, width)
		for index := 1; index < len(lines); index++ {
			lines[index] = strings.Repeat(" ", indent) + lines[index]
		}
		rows = append(rows, lines...)
	}
	return strings.Join(rows, "\n")
}

func consoleStateRoot() string {
	return envOrDefault("YOUEYE_CONSOLE_STATE_ROOT", "/var/lib/youeye-state")
}

// consoleScreenRecord is the console-access record's part about the box's own
// screen (youeye console screen).
type consoleScreenRecord struct {
	Schema         string `json:"schema"`
	ScreenOffAfter *int   `json:"screen_off_after_minutes"`
	// TextScreen: this text console instead of the drawn screen; absent is no.
	TextScreen bool `json:"text_screen"`
}

// What the box itself says about its network; the tests answer for it.
var (
	consoleAddress = netInterfaces
	consoleHasWiFi = wifi.Supported
	consoleRadio   = wifi.Radio
)

func readApplianceConsoleSnapshot() applianceConsoleSnapshot {
	root := consoleStateRoot()
	snapshot := applianceConsoleSnapshot{}
	// The box shows its release's version, never a build name: the committed
	// receipt's, else (before the first commit) the version being installed.
	readConsoleJSON(filepath.Join(root, "core-update/committed.json"), func(raw []byte) {
		var receipt struct {
			Release struct {
				Version string `json:"version"`
			} `json:"release"`
		}
		if json.Unmarshal(raw, &receipt) == nil {
			snapshot.Release = safeConsoleText(receipt.Release.Version, 64)
		}
	})
	if snapshot.Release == "" {
		readConsoleJSON(filepath.Join(root, "bootstrap/core-release.json"), func(raw []byte) {
			var release struct {
				Version string `json:"version"`
			}
			if json.Unmarshal(raw, &release) == nil && release.Version != "" {
				snapshot.Release, snapshot.Installing = safeConsoleText(release.Version, 64), true
			}
		})
	}
	readConsoleJSON(filepath.Join(root, "appliance-state.json"), func(raw []byte) {
		var state struct {
			Slots struct {
				Current string `json:"current"`
			} `json:"slots"`
		}
		if json.Unmarshal(raw, &state) == nil {
			snapshot.Slot = safeConsoleText(state.Slots.Current, 2)
		}
	})
	readConsoleJSON(filepath.Join(root, "first-deploy/progress.json"), func(raw []byte) {
		var progress struct {
			State  string `json:"state"`
			Stage  string `json:"stage"`
			Title  string `json:"title"`
			Detail string `json:"detail"`
		}
		if json.Unmarshal(raw, &progress) == nil {
			snapshot.Stage = safeConsoleText(progress.Stage, 48)
			snapshot.Detail = safeConsoleText(progress.Detail, 100)
			if progress.Title != "" {
				snapshot.Title = safeConsoleText(progress.Title, 60)
				snapshot.Detail = safeConsoleText(progress.Detail, 300)
			}
			snapshot.Waiting = progress.State == "waiting" && snapshot.Title != ""
		}
	})
	networkStatus := "bootstrap/network-status.json"
	var selected *wifi.Profile
	if consoleHasWiFi() {
		snapshot.HasRadio = consoleRadio("").State != "no-radio"
		if p, err := wifi.Load(filepath.Join(root, "bootstrap")); err == nil {
			selected = &p
			networkStatus = "bootstrap/wifi-status.json"
			snapshot.NetworkDetail = "Wi-Fi (" + safeConsoleText(p.SSID, 32) + ")"
		}
	}
	network := snapshot.NetworkDetail
	readConsoleJSON(filepath.Join(root, networkStatus), func(raw []byte) {
		var status struct {
			Phase  string `json:"phase"`
			Detail string `json:"detail"`
		}
		if json.Unmarshal(raw, &status) == nil {
			snapshot.NetworkPhase = safeConsoleText(status.Phase, 48)
			snapshot.NetworkDetail = strings.TrimSpace(snapshot.NetworkDetail + " " + safeConsoleText(status.Detail, 200))
		}
	})
	if !snapshot.Complete && snapshot.NetworkPhase == "needs_attention" && (snapshot.Waiting || snapshot.Stage == "network") {
		// The first start says itself what it waits for, once it has looked for
		// a while; setup goes on when the network is there.
		snapshot.NetworkPhase, snapshot.NetworkDetail = "waiting", ""
	}
	// Console access: only whether root has a password and password SSH is
	// on. The record holds password hashes; they are never shown.
	snapshot.ScreenOffAfter = consoleScreenOffDefault
	readConsoleJSON(filepath.Join(root, "bootstrap/console-access.json"), func(raw []byte) {
		var record struct {
			consoleScreenRecord
			RootPasswordHash string `json:"root_password_hash"`
			PasswordSSH      bool   `json:"password_ssh"`
			Claimed          bool   `json:"claimed"`
			Accounts         []struct {
				Admin  bool `json:"admin"`
				Locked bool `json:"locked"`
			} `json:"accounts"`
		}
		if json.Unmarshal(raw, &record) == nil && record.Schema == consoleAccessSchema {
			snapshot.ScreenOffAfter = consoleScreenOffAfter(record.ScreenOffAfter)
			// Spine treats a hash it can't use as no root password (root locked).
			snapshot.ConsoleRootPassword = validYescryptHash(record.RootPasswordHash)
			snapshot.ConsolePasswordSSH = record.PasswordSSH
			// Claimed is sticky (set by the first admin sync, cleared only by a
			// factory reset), so a lost or locked admin account never reopens it.
			snapshot.ConsoleUnclaimed = !record.Claimed
			for _, account := range record.Accounts {
				if account.Admin && !account.Locked {
					snapshot.ConsoleUnclaimed = false
				}
			}
		}
	})
	// A network change waiting to be kept (Spine's network-change record).
	readConsoleJSON(filepath.Join(root, "bootstrap/network-change.json"), func(raw []byte) {
		var change struct {
			Schema string `json:"schema"`
			Phase  string `json:"phase"`
			KeepBy string `json:"keep_by"`
		}
		if json.Unmarshal(raw, &change) == nil && change.Schema == "youeye.network-change.v1" && change.Phase == "waiting_keep" {
			if keepBy, err := time.Parse(time.RFC3339, change.KeepBy); err == nil {
				snapshot.NetworkChangeKeepBy = keepBy
			}
		}
	})
	snapshot.OwnerResetCode = readOwnerResetCode(root, envOrDefault("YOUEYE_CONSOLE_RUN_DIR", "/run/youeye/console"), time.Now())
	readConsoleJSON(envOrDefault("YOUEYE_CONSOLE_DEVELOPMENT_OVERLAY", "/run/youeye/development-overlay/installer.json"), func(raw []byte) {
		var overlay struct {
			Schema       string `json:"schema"`
			Component    string `json:"component"`
			State        string `json:"state"`
			Unsigned     bool   `json:"unsigned"`
			ArtifactID   string `json:"artifact_id"`
			SourceCommit string `json:"source_commit"`
		}
		if json.Unmarshal(raw, &overlay) == nil && overlay.Schema == "youeye.development-overlay-runtime.v1" && overlay.Component == "installer" && overlay.State == "active" && overlay.Unsigned {
			snapshot.OverlayArtifact = safeConsoleText(overlay.ArtifactID, 80)
			snapshot.OverlayCommit = safeConsoleText(overlay.SourceCommit, 40)
		}
	})
	snapshot.Domain, snapshot.SiteName, snapshot.SetupUnfinished = readConsoleSettings(envOrDefault("YOUEYE_CONSOLE_SETTINGS", "/var/lib/youeye/config/youeye.yaml"))
	readConsoleJSON(filepath.Join(root, "core-update/journal.json"), func(raw []byte) {
		var journal struct {
			Phase     string    `json:"phase"`
			UpdatedAt time.Time `json:"updated_at"`
		}
		if json.Unmarshal(raw, &journal) == nil {
			switch journal.Phase {
			case "", "committed", "cancelled", "rolled-back", "needs-recovery":
			default:
				// One that wrote nothing for so long is not at work any more.
				snapshot.AtWork = time.Since(journal.UpdatedAt) < 30*time.Minute
			}
		}
	})
	if !snapshot.AtWork {
		// The Control Panel's lock for a whole backup or restore.
		snapshot.AtWork = lockHeld(envOrDefault("YOUEYE_CONSOLE_BACKUP_LOCK", "/var/lib/youeye/backups/.operation.flock"))
	}
	if info, err := os.Stat(filepath.Join(root, "first-deploy/complete")); err == nil && info.Mode().IsRegular() {
		snapshot.Complete = true
	}
	if selected != nil {
		snapshot.liveWiFi(consoleRadio(selected.MAC), consoleAddress)
	} else {
		snapshot.IPv4Address, _ = consoleAddress("")
	}
	if snapshot.Complete && snapshot.IPv4Address != "" && snapshot.NetworkPhase == "needs_attention" {
		// The last check may be days old (a change that was undone, a release
		// source that was away): a box that is set up and has an address works.
		snapshot.NetworkPhase, snapshot.NetworkDetail = "ready", network
	}
	snapshot.LocalName = consoleLocalName(time.Now())
	snapshot.CAFingerprint = consoleCAFingerprint(filepath.Join(root, "tls/root.crt"))
	return snapshot
}

// lockHeld says whether a program holds the lock on a file, without taking it:
// a backup that starts at that moment would be refused.
func lockHeld(path string) bool {
	var info unix.Stat_t
	if unix.Stat(path, &info) != nil {
		return false
	}
	locks, err := os.ReadFile("/proc/locks")
	if err != nil {
		return false
	}
	device := uint64(info.Dev)
	file := fmt.Sprintf("%02x:%02x:%d", unix.Major(device), unix.Minor(device), info.Ino)
	for _, line := range strings.Split(string(locks), "\n") {
		// 1: FLOCK  ADVISORY  WRITE 1234 00:2f:5678 0 EOF; "->" waits for one.
		if fields := strings.Fields(line); len(fields) > 5 && fields[1] == "FLOCK" && fields[5] == file {
			return true
		}
	}
	return false
}

// readConsoleSettings returns the box's domain and its own name from the
// settings file, "" for what is not set yet or not usable, and whether the file
// says that setup is not finished. Only a plain false says so: a box whose file
// is missing, damaged or older counts as set up.
func readConsoleSettings(path string) (domain, siteName string, setupUnfinished bool) {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 1<<20 {
		return "", "", false
	}
	var settings struct {
		Domain         string    `yaml:"domain"`
		SiteName       string    `yaml:"site_name"`
		SetupCompleted yaml.Node `yaml:"setup_completed"`
	}
	// An entry of another kind elsewhere in the file leaves these as read.
	_ = yaml.Unmarshal(raw, &settings)
	completed := settings.SetupCompleted
	setupUnfinished = completed.ShortTag() == "!!bool" && strings.EqualFold(completed.Value, "false")
	domain = strings.TrimSpace(settings.Domain)
	if len(domain) > 253 || strings.ContainsAny(domain, "/\\:@ \t\r\n") {
		domain = ""
	}
	return safeConsoleText(domain, 253), safeConsoleText(settings.SiteName, 200), setupUnfinished
}

var ownerResetCodePattern = regexp.MustCompile(`^[A-Z0-9]{5}-[A-Z0-9]{5}$`)

// readOwnerResetCode returns the one-time owner reset code Spine issued after
// Recovery's "Reset owner password", while its State record is unexpired.
func readOwnerResetCode(stateRoot, runDir string, now time.Time) string {
	raw, err := os.ReadFile(filepath.Join(runDir, "owner-reset-code"))
	if err != nil || len(raw) > 64 {
		return ""
	}
	code := strings.TrimSpace(string(raw))
	if !ownerResetCodePattern.MatchString(code) {
		return ""
	}
	pending, err := os.ReadFile(filepath.Join(stateRoot, "console/owner-reset.json"))
	if err != nil || len(pending) > 1<<16 {
		return ""
	}
	var record struct {
		Schema    string `json:"schema"`
		ExpiresAt string `json:"expires_at"`
	}
	if json.Unmarshal(pending, &record) != nil || record.Schema != "youeye.owner-reset.v1" {
		return ""
	}
	expires, err := time.Parse(time.RFC3339, record.ExpiresAt)
	if err != nil || !now.Before(expires) {
		return ""
	}
	return code
}

// On a deployed box the boot check may be days old. Only the saved
// adapter with carrier, a default route and IPv4 can still be ready.
func (s *applianceConsoleSnapshot) liveWiFi(r wifi.Result, address func(string) (string, error)) {
	s.IPv4Address = ""
	if r.State == "ready" && r.Adapter != "" {
		if ip, err := address(r.Adapter); err == nil {
			s.IPv4Address = ip
		}
	}
	if s.IPv4Address == "" && s.NetworkPhase == "ready" {
		s.NetworkPhase = "waiting for Wi-Fi"
	} else if s.IPv4Address != "" && (s.NetworkPhase == "waiting for Wi-Fi" || s.Complete && s.NetworkPhase == "starting") {
		s.NetworkPhase = "ready"
	}
}

func netInterfaces(selected string) (string, error) {
	// Prefer the route owner. A bridge address cannot open setup on the LAN.
	routes, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return "", err
	}
	var interfaces []net.Addr
	for _, line := range strings.Split(string(routes), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 8 || fields[1] != "00000000" || fields[7] != "00000000" || (selected != "" && fields[0] != selected) {
			continue
		}
		iface, e := net.InterfaceByName(fields[0])
		if e != nil || iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagRunning == 0 {
			continue
		}
		interfaces, err = iface.Addrs()
		break
	}
	if err != nil {
		return "", err
	}
	for _, address := range interfaces {
		ip, _, parseErr := net.ParseCIDR(address.String())
		if parseErr == nil && ip.To4() != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
			return ip.String(), nil
		}
	}
	return "", errors.New("no usable IPv4 address")
}

// consoleSystemLine is "YouEye 0.7 · slot A" ("YouEye 0.7 Dev 5 (installing)"
// before the first commit): the release in the 0.Y.Z numbering.
func consoleSystemLine(snapshot applianceConsoleSnapshot) string {
	slot := "slot " + valueOr(snapshot.Slot, "?")
	if snapshot.Release == "" {
		return slot
	}
	release := "YouEye " + releasecache.DisplayVersion(snapshot.Release)
	if snapshot.Installing {
		release += " (installing)"
	}
	return release + " · " + slot
}

func readConsoleJSON(path string, apply func([]byte)) {
	raw, err := os.ReadFile(path)
	if err == nil && len(raw) <= 1<<20 {
		apply(raw)
	}
}

func safeConsoleText(value string, limit int) string {
	value = strings.Map(func(character rune) rune {
		if character < 0x20 || character == 0x7f {
			return -1
		}
		return character
	}, strings.TrimSpace(value))
	if len(value) > limit {
		// Never half a letter.
		for limit > 0 && !utf8.RuneStart(value[limit]) {
			limit--
		}
		return value[:limit]
	}
	return value
}

func valueOr(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

// RunApplianceConsole runs the always-available local bootstrap/status TUI.
func RunApplianceConsole(opts CLIOptions) error {
	if opts.ConsoleScreenState {
		return PrintConsoleScreenState()
	}
	var screen consoleScreen
	ownVT := 1
	if opts.ConsoleKind == "physical" {
		if vt, ok := stdinVT(); ok {
			ownVT = vt
			screen = vtScreen{fd: os.Stdin.Fd()}
			// On exit too (the start turns it on as well).
			defer screen.Unblank()
		}
	}
	program := tea.NewProgram(newApplianceConsoleModel(opts.ConsoleKind, screen, ownVT), tea.WithAltScreen(), tea.WithFPS(5))
	_, err := program.Run()
	return err
}
