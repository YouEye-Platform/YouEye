package installer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/releasecache"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

const defaultInteractiveApplianceAnswerPath = "/run/youeye-appliance/interactive-answer.json"

type applianceWizardStage int

const (
	applianceWizardLoading applianceWizardStage = iota
	applianceWizardTarget
	applianceWizardWiFi
	applianceWizardReview
	applianceWizardErase
	// Advanced options and its pages; nobody has to see them.
	applianceWizardOptions
	applianceWizardRelease
	applianceWizardSSH
	applianceWizardConsoleAccess
	applianceWizardNetwork
)

type applianceWizardLoadedMsg struct {
	bundle           verifiedApplianceBundle
	offline          *offlineRelease
	disks            []applianceDisk
	adapters         []applianceNetworkAdapter
	installed        map[string]installedApplianceIdentity
	identityWarnings map[string]string
	err              error
}

type applianceWizardModel struct {
	link     *liveLink
	wireless wifiForm
	lookup   *releaseLookup
	// verdict is what is known about the chosen source and channel; asking is
	// the question that is running, if any.
	verdict       releaseVerdict
	asking        applianceReleasePolicy
	width, height int
	config        installConfig
	runner        applianceCommandRunner
	answerPath    string

	stage  applianceWizardStage
	bundle verifiedApplianceBundle
	// offline: the offline installer's own release; there is then no
	// Software page.
	offline  *offlineRelease
	disks    []applianceDisk
	adapters []applianceNetworkAdapter

	installed        map[string]installedApplianceIdentity
	identityWarnings map[string]string
	err              error

	targetCur  int
	releaseCur int
	sshCur     int
	consoleCur int

	// The network: whichever port has the cable, unless the owner chose
	// something else. network is "dhcp", "static" or "wifi", port a chosen
	// port's MAC, fixed the address, gateway and DNS, joined the Wi-Fi the
	// installer is on (its password is not kept here).
	network string
	port    string
	fixed   [3]string
	joined  wifi.Credentials
	ports   portForm
	// optionCur is the row on Advanced options, before what the open page had
	// when it was opened.
	optionCur int
	before    optionValues
	// wifiStep: the Wi-Fi page is one of this installation's steps.
	wifiStep bool
	wifiFrom applianceWizardStage
	// lookSerial counts the visits to the Wi-Fi page's list; endLook ends a
	// scan that runs for it.
	lookSerial int
	endLook    context.CancelFunc

	networkInputs   []textinput.Model
	networkFocus    int
	sshInput        textinput.Model
	releaseInputs   map[string]textinput.Model
	releaseFocus    int
	releaseProvider string
	consoleInputs   []textinput.Model
	consoleRoot     bool
	consoleSSH      bool
	consolePolicy   consoleAccessPolicy
	eraseCur        int
	inputErr        string
	done            bool
}

func newApplianceWizardModel(cfg installConfig, runner applianceCommandRunner) applianceWizardModel {
	address := textinput.New()
	address.Placeholder = "192.0.2.10/24"
	address.Width = 30
	gateway := textinput.New()
	gateway.Placeholder = "192.0.2.1"
	gateway.Width = 30
	dns := textinput.New()
	dns.Placeholder = "192.0.2.53"
	dns.Width = 30
	sshKey := textinput.New()
	sshKey.Placeholder = "ssh-ed25519 AAAA..."
	sshKey.Width = 64
	releaseInputs := make(map[string]textinput.Model)
	for _, key := range []string{"api"} {
		input := textinput.New()
		input.Width = 52
		input.CharLimit = 256
		releaseInputs[key] = input
	}
	password := textinput.New()
	password.EchoMode = textinput.EchoPassword
	password.EchoCharacter = '•'
	password.Width = 36
	password.CharLimit = 256
	confirm := password
	for _, input := range []*textinput.Model{&address, &gateway, &dns, &sshKey, &password, &confirm} {
		styleTextInput(input)
	}
	for key, input := range releaseInputs {
		styleTextInput(&input)
		releaseInputs[key] = input
	}
	return applianceWizardModel{
		config: cfg, runner: runner, answerPath: defaultInteractiveApplianceAnswerPath,
		stage: applianceWizardLoading, network: "dhcp", networkInputs: []textinput.Model{address, gateway, dns},
		sshInput: sshKey, releaseInputs: releaseInputs, releaseProvider: defaultApplianceProvider,
		consoleInputs: []textinput.Model{password, confirm},
		consolePolicy: defaultConsoleAccessPolicy(),
	}
}

// styleTextInput gives a field the screens' look: the row's marker shows focus,
// so the field has no prompt of its own, and its example text is readable.
func styleTextInput(input *textinput.Model) {
	input.Prompt = ""
	input.PlaceholderStyle = theme.Dim
}

func (w applianceWizardModel) Init() tea.Cmd {
	return func() tea.Msg {
		return loadApplianceWizardInventory(w.config.ApplianceManifestPath, w.config.OfflineDir, w.runner)
	}
}

// loadApplianceWizardInventory verifies the media's release and discovers the
// drives, wired adapters and existing installations. The text wizard and the
// web installer (serve) both start from it.
func loadApplianceWizardInventory(manifestPath, offlineDir string, runner applianceCommandRunner) applianceWizardLoadedMsg {
	bundle, err := verifyApplianceBundle(manifestPath)
	if err != nil {
		return applianceWizardLoadedMsg{err: err}
	}
	offline, err := readOfflineRelease(offlineDir, bundle)
	if err != nil {
		return applianceWizardLoadedMsg{err: err}
	}
	root := bundle.Assets["system-root"].Manifest
	rootBytes := root.UncompressedSizeBytes
	if rootBytes == 0 {
		rootBytes = root.SizeBytes
	}
	if _, err := applianceRootSlotSize(rootBytes); err != nil {
		return applianceWizardLoadedMsg{err: err}
	}
	disks, err := discoverApplianceDisks(runner)
	if err != nil {
		return applianceWizardLoadedMsg{err: err}
	}
	adapters, err := discoverApplianceNetworkAdapters()
	if err != nil {
		return applianceWizardLoadedMsg{err: fmt.Errorf("discover wired network adapters: %w", err)}
	}
	installed := make(map[string]installedApplianceIdentity)
	warnings := make(map[string]string)
	for _, disk := range disks {
		if len(nonBlankSignatures(disk.Signatures)) == 0 {
			continue
		}
		identity, identityErr := inspectInstalledApplianceIdentity(runner, disk)
		if identityErr != nil {
			warnings[disk.Path] = "YouEye seems to be on this drive, but its details could not be read."
			continue
		}
		if identity != nil {
			installed[disk.Path] = *identity
		}
	}
	return applianceWizardLoadedMsg{bundle: bundle, offline: offline, disks: disks, adapters: adapters, installed: installed, identityWarnings: warnings}
}

func (w applianceWizardModel) Update(msg tea.Msg) (applianceWizardModel, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		w.width, w.height = msg.Width, msg.Height
		return w, nil
	case applianceWizardLoadedMsg:
		w.err = msg.err
		if msg.err != nil {
			return w, nil
		}
		w.link = newLiveLink(msg.bundle)
		w.lookup = newReleaseLookup(msg.bundle, msg.offline)
		w.bundle, w.offline, w.disks, w.adapters = msg.bundle, msg.offline, msg.disks, msg.adapters
		w.installed, w.identityWarnings = msg.installed, msg.identityWarnings
		w.stage = applianceWizardTarget
		w.targetCur = w.firstValidDisk()
		if w.targetCur < 0 {
			w.targetCur = 0
			w.inputErr = "No supported installation drive is available."
		}
		return w, watchPorts()
	case portsMsg:
		if msg.err == nil {
			w.adapters = msg.adapters
		}
		return w, watchPorts()
	case lookupMsg:
		return w.releaseAnswered(msg)
	case wifiReply:
		return w.wifiResult(msg)
	case wifiTick:
		return w.wifiProgress(msg)
	case lookResult:
		return w.looked(msg)
	case lookDue:
		if int(msg) != w.lookSerial {
			return w, nil
		}
		return w.look()
	case tea.KeyMsg:
		if w.stage == applianceWizardWiFi {
			return w.wifiKey(msg)
		}
		return w.handleKey(msg)
	}
	return w, nil
}

type portsMsg struct {
	adapters []applianceNetworkAdapter
	err      error
}

// watchPorts reads the wired ports again in a second: a cable plugged in or
// pulled while the installer is open shows at once.
func watchPorts() tea.Cmd {
	return tea.Tick(time.Second, func(time.Time) tea.Msg {
		adapters, err := discoverApplianceNetworkAdapters()
		return portsMsg{adapters: adapters, err: err}
	})
}

// needsWiFiStep: only a machine with a radio and no cable is asked about its
// network.
func (w applianceWizardModel) needsWiFiStep() bool {
	return w.link != nil && !cableIn(w.adapters)
}

type lookupMsg struct {
	policy  applianceReleasePolicy
	verdict releaseVerdict
}

// openReview shows the review and asks whether the channel's release takes
// this installer. The page never waits for the answer.
func (w applianceWizardModel) openReview() (applianceWizardModel, tea.Cmd) {
	w.stage, w.inputErr = applianceWizardReview, ""
	return w.askRelease()
}

// askRelease asks about the chosen source and channel, once at a time.
func (w applianceWizardModel) askRelease() (applianceWizardModel, tea.Cmd) {
	lookup, policy := w.lookup, w.releasePolicyAnswer()
	w.verdict = lookup.verdict(policy)
	if lookup == nil || w.asking == policy {
		return w, nil
	}
	w.asking = policy
	return w, func() tea.Msg {
		return lookupMsg{policy: policy, verdict: lookup.look(context.Background(), policy)}
	}
}

func (w applianceWizardModel) releaseAnswered(msg lookupMsg) (applianceWizardModel, tea.Cmd) {
	if msg.policy == w.asking {
		w.asking = applianceReleasePolicy{}
	}
	if msg.policy != w.releasePolicyAnswer() {
		return w, nil
	}
	w.verdict = msg.verdict
	if w.verdict.refusal() != nil && w.stage == applianceWizardErase {
		w.stage, w.inputErr = applianceWizardReview, ""
	}
	return w, nil
}

// useOffered chooses the channel whose release takes this installer.
func (w applianceWizardModel) useOffered() (applianceWizardModel, tea.Cmd) {
	index := slices.Index(w.offeredChannels(), w.verdict.Channel)
	if w.verdict.refusal() == nil || index < 0 {
		return w, nil
	}
	w.releaseCur = index
	return w.openReview()
}

func (w applianceWizardModel) atFirstStep() bool {
	return w.stage == applianceWizardLoading || w.stage == applianceWizardTarget
}

func (w applianceWizardModel) handleKey(msg tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	key := msg.String()
	if w.err != nil {
		return w, nil
	}
	switch w.stage {
	case applianceWizardTarget:
		return w.handleDiskKey(key)
	case applianceWizardOptions:
		return w.handleOptionsKey(key)
	case applianceWizardNetwork:
		return w.handleNetworkKey(msg)
	case applianceWizardRelease:
		return w.handleReleaseKey(msg)
	case applianceWizardSSH:
		return w.handleSSHKey(msg)
	case applianceWizardConsoleAccess:
		return w.handleConsoleAccessKey(msg)
	case applianceWizardReview:
		switch key {
		case "esc":
			w.inputErr = ""
			if w.wifiStep {
				return w.openWiFi(applianceWizardTarget)
			}
			w.stage = applianceWizardTarget
		case "a", "A":
			return w.openOptions()
		case "u", "U":
			return w.useOffered()
		case "enter", " ":
			w.verdict = w.lookup.verdict(w.releasePolicyAnswer())
			if w.verdict.refusal() != nil {
				// The page says why, and what to choose instead.
				return w, nil
			}
			w.stage = applianceWizardErase
			w.eraseCur = 0
			w.inputErr = ""
		}
	case applianceWizardErase:
		switch key {
		case "esc":
			return w.openReview()
		case "up", "down", "left", "right", "j", "k":
			w.eraseCur = 1 - w.eraseCur
			w.inputErr = ""
		case "n":
			w.eraseCur = 0
		case "y":
			w.eraseCur = 1
		case "enter":
			if w.eraseCur == 0 {
				w, ask := w.openReview()
				w.inputErr = "Installation cancelled. No disks were changed."
				return w, ask
			}
			return w.finish()
		}
	}
	return w, nil
}

func (w applianceWizardModel) handleDiskKey(key string) (applianceWizardModel, tea.Cmd) {
	cur := &w.targetCur
	switch key {
	case "up", "k":
		if *cur > 0 {
			*cur--
		}
		w.inputErr = ""
	case "down", "j":
		if *cur < len(w.disks)-1 {
			*cur++
		}
		w.inputErr = ""
	case "enter", " ":
		if len(w.disks) == 0 || *cur < 0 || *cur >= len(w.disks) {
			w.inputErr = "No disk is selected."
			return w, nil
		}
		if err := w.diskCandidateError(*cur); err != nil {
			w.inputErr = err.Error()
			return w, nil
		}
		// A drive with YouEye on it is erased like any other: the installer
		// no longer offers to keep an old installation.
		w.wifiStep = w.needsWiFiStep()
		if w.wifiStep {
			return w.openWiFi(applianceWizardTarget)
		}
		return w.openReview()
	}
	return w, nil
}

func (w applianceWizardModel) releaseInputKeys() []string {
	keys := []string{}
	if w.releaseProvider != defaultApplianceProvider {
		keys = append(keys, "api")
	}
	return keys
}

func (w applianceWizardModel) handleReleaseKey(msg tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	key := msg.String()
	inputKeys := w.releaseInputKeys()
	if len(inputKeys) > 0 && w.releaseInputs["api"].Focused() && len(msg.Runes) > 0 {
		key = "" // typed into the repository URL
	}
	switch key {
	case "up", "k":
		offered := len(w.offeredChannels())
		w.releaseCur = (w.channelIndex() + offered - 1) % offered
		w.blurReleaseInputs()
		w.inputErr = ""
	case "down", "j":
		w.releaseCur = (w.channelIndex() + 1) % len(w.offeredChannels())
		w.blurReleaseInputs()
		w.inputErr = ""
	case "left", "right":
		providers := []string{"github", "custom"}
		index := 0
		for candidate, provider := range providers {
			if provider == w.releaseProvider {
				index = candidate
			}
		}
		if key == "right" {
			index = (index + 1) % len(providers)
		} else {
			index = (index + len(providers) - 1) % len(providers)
		}
		// The channel stays when the new source publishes it; Alpha and Dev
		// move to Stable on the official source.
		channel := w.channel()
		w.releaseProvider = providers[index]
		w.releaseCur = 0
		for candidate, offered := range w.offeredChannels() {
			if offered == channel {
				w.releaseCur = candidate
			}
		}
		w.blurReleaseInputs()
		w.inputErr = ""
	case "tab":
		if len(inputKeys) > 0 {
			w.releaseFocus = (w.releaseFocus + 1) % len(inputKeys)
			return w, w.focusReleaseInput(inputKeys[w.releaseFocus])
		}
	case "shift+tab":
		if len(inputKeys) > 0 {
			w.releaseFocus = (w.releaseFocus + len(inputKeys) - 1) % len(inputKeys)
			return w, w.focusReleaseInput(inputKeys[w.releaseFocus])
		}
	case "esc":
		return w.dropOption()
	case "enter":
		if w.releaseProvider != defaultApplianceProvider && strings.TrimSpace(w.releaseInputs["api"].Value()) == "" {
			w.inputErr = customRepositoryRequired
			return w, nil
		}
		if err := w.checkPage(); err != nil {
			w.inputErr = err.Error()
			return w, nil
		}
		w = w.saveOption()
		return w.askRelease()
	default:
		if len(inputKeys) > 0 {
			if w.releaseFocus >= len(inputKeys) {
				w.releaseFocus = 0
			}
			inputKey := inputKeys[w.releaseFocus]
			input := w.releaseInputs[inputKey]
			var cmd tea.Cmd
			input, cmd = input.Update(msg)
			w.releaseInputs[inputKey] = input
			w.inputErr = ""
			return w, cmd
		}
	}
	return w, nil
}

func (w applianceWizardModel) handleSSHKey(msg tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	key := msg.String()
	switch key {
	case "up":
		w.sshCur = 0
		w.sshInput.Blur()
		w.inputErr = ""
	case "down":
		w.sshCur = 1
		w.inputErr = ""
		return w, w.sshInput.Focus()
	case "esc":
		return w.dropOption()
	case "enter":
		if w.sshCur == 1 && strings.TrimSpace(w.sshInput.Value()) == "" {
			w.inputErr = "Paste a public SSH key, or select No SSH key."
			return w, nil
		}
		if err := w.checkPage(); err != nil {
			w.inputErr = err.Error()
			return w, nil
		}
		return w.saveOption(), nil
	default:
		if w.sshCur == 1 {
			w.inputErr = ""
			var cmd tea.Cmd
			w.sshInput, cmd = w.sshInput.Update(msg)
			return w, cmd
		}
	}
	return w, nil
}

// Console access rows: 0 root password on/off, 1 password SSH, 2 password,
// 3 confirm, 4 save. Rows 1-3 exist only with a root password.
func (w applianceWizardModel) consoleRows() []int {
	if w.consoleRoot {
		return []int{0, 1, 2, 3, 4}
	}
	return []int{0, 4}
}

func (w applianceWizardModel) moveConsoleCursor(step int) applianceWizardModel {
	rows := w.consoleRows()
	position := 0
	for index, row := range rows {
		if row == w.consoleCur {
			position = index
		}
	}
	w.consoleCur = rows[(position+step+len(rows))%len(rows)]
	return w
}

func (w applianceWizardModel) toggleConsoleRow() applianceWizardModel {
	switch w.consoleCur {
	case 0:
		w.consoleRoot = !w.consoleRoot
		if !w.consoleRoot {
			w.consoleSSH = false
		}
	case 1:
		w.consoleSSH = !w.consoleSSH
	}
	return w
}

func (w applianceWizardModel) handleConsoleAccessKey(msg tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	key := msg.String()
	if w.consoleCur == 2 || w.consoleCur == 3 {
		switch key {
		case "left", "right", " ":
			key = "" // typed into the password
		}
	}
	switch key {
	case "up", "shift+tab":
		w = w.moveConsoleCursor(-1)
		return w, w.focusConsoleInput()
	case "down", "tab":
		w = w.moveConsoleCursor(1)
		return w, w.focusConsoleInput()
	case "left", "right", " ":
		w = w.toggleConsoleRow()
		w.inputErr = ""
	case "esc":
		return w.dropOption()
	case "enter":
		if w.consoleCur != 4 {
			if w.consoleCur <= 1 {
				w = w.toggleConsoleRow()
				return w, nil
			}
			w = w.moveConsoleCursor(1)
			return w, w.focusConsoleInput()
		}
		policy, err := w.buildConsolePolicy()
		if err != nil {
			w.inputErr = err.Error()
			return w, nil
		}
		w.consolePolicy = policy
		return w.saveOption(), nil
	default:
		if w.consoleCur == 2 || w.consoleCur == 3 {
			index := w.consoleCur - 2
			input := w.consoleInputs[index]
			var cmd tea.Cmd
			input, cmd = input.Update(msg)
			w.consoleInputs[index] = input
			w.inputErr = ""
			return w, cmd
		}
	}
	return w, nil
}

func (w applianceWizardModel) buildConsolePolicy() (consoleAccessPolicy, error) {
	return buildConsoleAccess(
		w.consoleRoot,
		w.consoleSSH,
		w.consoleInputs[0].Value(),
		w.consoleInputs[1].Value(),
		w.consolePolicy,
	)
}

func (w *applianceWizardModel) blurNetworkInputs() {
	for i := range w.networkInputs {
		w.networkInputs[i].Blur()
	}
}

func (w *applianceWizardModel) focusNetworkInput(index int) tea.Cmd {
	w.networkFocus = index
	var focused tea.Cmd
	for i := range w.networkInputs {
		if i == index {
			focused = w.networkInputs[i].Focus()
		} else {
			w.networkInputs[i].Blur()
		}
	}
	return focused
}

func (w *applianceWizardModel) blurReleaseInputs() {
	for key, input := range w.releaseInputs {
		input.Blur()
		w.releaseInputs[key] = input
	}
}

func (w *applianceWizardModel) focusReleaseInput(key string) tea.Cmd {
	w.blurReleaseInputs()
	input := w.releaseInputs[key]
	command := input.Focus()
	w.releaseInputs[key] = input
	return command
}

func (w *applianceWizardModel) blurConsoleInputs() {
	for index := range w.consoleInputs {
		w.consoleInputs[index].Blur()
	}
}

func (w *applianceWizardModel) focusConsoleInput() tea.Cmd {
	w.blurConsoleInputs()
	if w.consoleCur != 2 && w.consoleCur != 3 {
		return nil
	}
	return w.consoleInputs[w.consoleCur-2].Focus()
}

func (w applianceWizardModel) firstValidDisk() int {
	for i := range w.disks {
		if w.diskCandidateError(i) == nil {
			return i
		}
	}
	return -1
}

func (w applianceWizardModel) diskCandidateError(index int) error {
	if index < 0 || index >= len(w.disks) {
		return fmt.Errorf("no installation drive is selected")
	}
	disk := w.disks[index]
	serial := strings.TrimSpace(disk.Serial)
	if serial == "" {
		return fmt.Errorf("%s has no stable serial identity", disk.Path)
	}
	matches := 0
	for _, candidate := range w.disks {
		if strings.EqualFold(strings.TrimSpace(candidate.Serial), serial) {
			matches++
		}
	}
	if matches != 1 {
		return fmt.Errorf("serial %q is duplicated across %d disks", serial, matches)
	}
	if err := validateApplianceTargetDisk("installation drive", disk, true); err != nil {
		return err
	}
	if disk.SizeBytes < applianceTargetMinBytes {
		return fmt.Errorf("installation drive needs at least %s; %s is %s", formatBytes(applianceTargetMinBytes), disk.Path, formatBytes(disk.SizeBytes))
	}
	return nil
}

func (w applianceWizardModel) selectedDisk() (applianceDisk, error) {
	if err := w.diskCandidateError(w.targetCur); err != nil {
		return applianceDisk{}, err
	}
	return w.disks[w.targetCur], nil
}

// applianceChoices are the owner's installer choices. The text wizard reads
// them from its widgets and the web installer receives them as JSON; both turn
// them into the answer through answerFor, so the same choices always give the
// same answer. Installing always erases the drive: neither installer offers to
// keep an existing YouEye (the engine still reads a preserve-reinstall answer
// written some other way, and resumes such a journal).
type applianceChoices struct {
	// Disk is the installation drive's device path.
	Disk string `json:"disk"`
	// AdapterMAC is a port the owner chose; empty means whichever wired port
	// has the cable.
	AdapterMAC string `json:"adapter_mac"`
	// The interactive Wi-Fi selection identifies a join. It never enters the answer.
	WiFiSSID     string `json:"wifi_ssid,omitempty"`
	WiFiSecurity string `json:"wifi_security,omitempty"`
	// Network is "dhcp", "static" or "wifi".
	Network string `json:"network"`
	Address string `json:"address"`
	Gateway string `json:"gateway"`
	DNS     string `json:"dns"`
	Channel string `json:"channel"`
	// Repository is a custom release repository URL; empty means the official one.
	Repository string `json:"repository"`
	// SSHKey is one public key for root SSH; empty means none.
	SSHKey string `json:"ssh_key"`
}

// checkTransactionID stands in for the installation's own ID while choices are
// only checked.
const checkTransactionID = "00000000000000000000000000000000"

const customRepositoryRequired = "Enter the repository URL, or choose the official source."

// choices reads the text wizard's widgets.
func (w applianceWizardModel) choices() applianceChoices {
	c := applianceChoices{Network: w.network, AdapterMAC: w.port, Channel: w.channel()}
	if w.targetCur >= 0 && w.targetCur < len(w.disks) {
		c.Disk = w.disks[w.targetCur].Path
	}
	switch w.network {
	case "wifi":
		c.WiFiSSID, c.WiFiSecurity = w.joined.SSID, w.joined.Security
	case "static":
		c.Address, c.Gateway, c.DNS = w.fixed[0], w.fixed[1], w.fixed[2]
	}
	if w.releaseProvider != defaultApplianceProvider {
		c.Repository = w.releaseInputs["api"].Value()
	}
	if w.sshCur == 1 {
		c.SSHKey = w.sshInput.Value()
	}
	return c
}

// fixedAddress checks a fixed address in the owner's words, and names the port
// it belongs to: the chosen one, else the one with the cable.
func (c applianceChoices) fixedAddress(adapters []applianceNetworkAdapter) (applianceChoices, error) {
	if ip, _, err := net.ParseCIDR(strings.TrimSpace(c.Address)); err != nil || ip.To4() == nil {
		return c, errors.New("Enter the fixed address with its prefix length, like 192.0.2.10/24.")
	}
	if ip := net.ParseIP(strings.TrimSpace(c.Gateway)); ip == nil || ip.To4() == nil {
		return c, errors.New("Enter the gateway's address, like 192.0.2.1.")
	}
	if ip := net.ParseIP(strings.TrimSpace(c.DNS)); ip == nil || ip.To4() == nil {
		return c, errors.New("Enter the DNS server's address, like 192.0.2.53.")
	}
	if c.AdapterMAC == "" && len(adapters) > 0 {
		if len(adapters) > 1 && !cableIn(adapters) {
			// Also with a cable in: a joined Wi-Fi holds the ports down.
			return c, errors.New("No port shows a cable. Choose the port for the fixed address.")
		}
		c.AdapterMAC = adapters[0].MAC
	}
	return c, nil
}

func (c applianceChoices) networkAnswer() applianceAnswerNetwork {
	if c.Network != "static" {
		return applianceAnswerNetwork{Mode: "dhcp", AdapterMAC: c.AdapterMAC}
	}
	return applianceAnswerNetwork{
		Mode: "static", AdapterMAC: c.AdapterMAC, Address: strings.TrimSpace(c.Address),
		Gateway: strings.TrimSpace(c.Gateway), DNS: strings.TrimSpace(c.DNS),
	}
}

func (c applianceChoices) releasePolicy() applianceReleasePolicy {
	policy := applianceReleasePolicy{Schema: releasePolicySchema, Repository: releasecache.OfficialRepository, Channel: c.Channel}
	if strings.TrimSpace(c.Repository) != "" {
		repository, err := releasecache.CanonicalRepository(c.Repository)
		if err != nil {
			repository = "invalid-repository-url"
		}
		policy.Repository = repository
	}
	return policy
}

// wizardChannels are the release channels in the order the wizard lists them.
var wizardChannels = []string{"stable", "beta", "alpha", "dev"}

// channelLabels name each channel in the wizard's list.
var channelLabels = map[string]struct{ title, detail string }{
	"stable": {"Stable", "Recommended"},
	"beta":   {"Beta", "Next release, tested"},
	"alpha":  {"Alpha", "Early builds"},
	"dev":    {"Dev", "Every build; may break"},
}

// offeredChannels are the channels a source publishes: Stable and Beta on the
// official one, every channel from a repository URL.
func offeredChannels(repository string) []string {
	if repository != releasecache.OfficialRepository {
		return wizardChannels
	}
	offered := []string{}
	for _, channel := range wizardChannels {
		if slices.Contains(releasecache.OfficialChannels, channel) {
			offered = append(offered, channel)
		}
	}
	return offered
}

func (w applianceWizardModel) offeredChannels() []string {
	if w.releaseProvider != defaultApplianceProvider {
		return wizardChannels
	}
	return offeredChannels(releasecache.OfficialRepository)
}

// channelIndex is releaseCur within the offered channels.
func (w applianceWizardModel) channelIndex() int {
	if offered := len(w.offeredChannels()); w.releaseCur < 0 || w.releaseCur >= offered {
		return 0
	}
	return w.releaseCur
}

// channel is the chosen channel.
func (w applianceWizardModel) channel() string {
	return w.offeredChannels()[w.channelIndex()]
}

func (w applianceWizardModel) releasePolicyAnswer() applianceReleasePolicy {
	return w.choices().releasePolicy()
}

func (w applianceWizardModel) currentAnswer(eraseConfirmed bool, transactionID string) (applianceAnswer, error) {
	return w.answerFor(w.choices(), w.consolePolicy, eraseConfirmed, transactionID)
}

// checkPage checks everything but the network, for the pages without it: a
// fixed address may wait for its cable, which the review and the network page
// say.
func (w applianceWizardModel) checkPage() error {
	w.network, w.port = "dhcp", ""
	_, err := w.currentAnswer(true, checkTransactionID)
	return err
}

// answerFor validates choices against the discovered drives and builds the
// answer the installer engine reads.
func (w applianceWizardModel) answerFor(c applianceChoices, console consoleAccessPolicy, eraseConfirmed bool, transactionID string) (applianceAnswer, error) {
	w.targetCur = -1
	for index, disk := range w.disks {
		if disk.Path == c.Disk {
			w.targetCur = index
		}
	}
	if c.Network != "" && c.Network != "dhcp" && c.Network != "wifi" && c.Network != "static" {
		return applianceAnswer{}, fmt.Errorf("Choose a network cable or Wi-Fi.")
	}
	target, err := w.selectedDisk()
	if err != nil {
		return applianceAnswer{}, err
	}
	if c.Network == "static" {
		if c, err = c.fixedAddress(w.adapters); err != nil {
			return applianceAnswer{}, err
		}
	}
	answer := applianceAnswer{
		Schema: applianceAnswerSchema, Operation: "erase-install", TransactionID: transactionID,
		TargetSerial: target.Serial, EraseConfirmed: eraseConfirmed, Network: c.networkAnswer(),
		ReleasePolicy: c.releasePolicy(), ConsoleAccess: console,
	}
	if key := strings.TrimSpace(c.SSHKey); key != "" {
		answer.AuthorizedKeys = []string{key}
	}
	if w.offline != nil {
		// The offline installer's own release, whatever channel was sent.
		answer.ReleasePolicy, answer.CoreRelease = w.offline.policy(), w.offline.selection()
	}
	if err := validateApplianceAnswer(answer); err != nil {
		return applianceAnswer{}, err
	}
	return answer, nil
}

func (w applianceWizardModel) targetIsNonBlank() bool {
	target, err := w.selectedDisk()
	if err != nil {
		return false
	}
	return len(nonBlankSignatures(target.Signatures)) > 0
}

func (w applianceWizardModel) finish() (applianceWizardModel, tea.Cmd) {
	transactionID, err := newApplianceTransactionID()
	if err != nil {
		w.inputErr = err.Error()
		return w, nil
	}
	answer, err := w.currentAnswer(true, transactionID)
	if err != nil {
		w.inputErr = err.Error()
		return w, nil
	}
	if w.verdict = w.lookup.verdict(w.releasePolicyAnswer()); w.verdict.refusal() != nil {
		w.stage, w.inputErr = applianceWizardReview, ""
		return w, nil
	}
	if err := w.link.bind(w.choices(), &w.config); err != nil {
		w.inputErr = err.Error()
		return w, nil
	}
	w.config.ownScreens = true
	if err := writeApplianceAnswerFile(w.answerPath, answer); err != nil {
		w.inputErr = err.Error()
		return w, nil
	}
	w.config.ApplianceAnswerPath = w.answerPath
	w.done = true
	return w, nil
}

func writeApplianceAnswerFile(path string, answer applianceAnswer) error {
	if err := validateApplianceAnswer(answer); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return fmt.Errorf("create appliance answer directory: %w", err)
	}
	raw, err := json.MarshalIndent(answer, "", "  ")
	if err != nil {
		return fmt.Errorf("encode appliance answer: %w", err)
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(dir, ".interactive-answer-*")
	if err != nil {
		return fmt.Errorf("create appliance answer: %w", err)
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0600); err != nil {
		tmp.Close()
		return fmt.Errorf("protect appliance answer: %w", err)
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return fmt.Errorf("write appliance answer: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("sync appliance answer: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close appliance answer: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("activate appliance answer: %w", err)
	}
	return nil
}

func (w applianceWizardModel) View() string {
	var title, body, hint string
	step := ""
	switch {
	case w.err != nil:
		title = "Installer preflight failed"
		body = theme.Danger.Render(strings.Join(wrapText(w.err.Error(), 66), "\n"))
		hint = "Ctrl+C turns the machine off without changing disks"
	case w.stage == applianceWizardLoading:
		title = "YouEye Installer"
		body = theme.Body.Render("Verifying the release and discovering target disks...")
		hint = "No target disk has been changed"
	case w.stage == applianceWizardTarget:
		title, step = "Choose installation drive", w.step()
		body = w.diskListView(w.targetCur)
		hint = "Up/Down select · Enter continue · Esc turn off"
	case w.stage == applianceWizardWiFi:
		title = "Wi-Fi"
		if w.wifiFrom == applianceWizardTarget {
			step = w.step()
		}
		body, hint = w.wifiView()
	case w.stage == applianceWizardReview:
		title, step = "Review installation", w.step()
		body = w.reviewView()
		hint = "Enter install · A Advanced options · Esc back"
		if w.verdict.refusal() != nil {
			hint = "A Advanced options · Esc back"
		}
	case w.stage == applianceWizardOptions:
		title = "Advanced options"
		body = w.optionsView()
		hint = "Up/Down select · Enter change · Esc back"
	case w.stage == applianceWizardRelease:
		title = "Software"
		body = w.releaseView()
		hint = "Up/Down channel · Tab field · Enter save · Esc back"
	case w.stage == applianceWizardSSH:
		title = "SSH keys"
		body = w.sshView()
		hint = "Up/Down select · Enter save · Esc back"
	case w.stage == applianceWizardConsoleAccess:
		title = "Root password"
		body = w.consoleAccessView()
		hint = "Up/Down move · Space toggle · Enter choose · Esc back"
	case w.stage == applianceWizardNetwork:
		title = "Network"
		body = w.networkView()
		switch networkModes[w.ports.cur] {
		case "wifi":
			hint = "Up/Down choose · Enter choose a Wi-Fi · Esc back"
		case "static":
			hint = "Up/Down choose · Tab fields · A port · Enter save · Esc back"
		default:
			hint = "Up/Down choose · A port · Enter save · Esc back"
		}
	case w.stage == applianceWizardErase:
		title = "Erase this drive?"
		body = w.eraseView()
		hint = "Up/Down choose · Enter confirm · Esc back"
	}
	return installerPanel(w.width, w.height, step, title, body, w.inputErr, hint)
}

// steps are the pages everyone sees, as the graphical installer counts them.
func (w applianceWizardModel) steps() []applianceWizardStage {
	wifiStep := w.wifiStep
	if w.stage == applianceWizardTarget {
		wifiStep = w.needsWiFiStep()
	}
	if wifiStep {
		return []applianceWizardStage{applianceWizardTarget, applianceWizardWiFi, applianceWizardReview}
	}
	return []applianceWizardStage{applianceWizardTarget, applianceWizardReview}
}

func (w applianceWizardModel) step() string {
	steps := w.steps()
	return fmt.Sprintf("Step %d of %d", slices.Index(steps, w.stage)+1, len(steps))
}

// wizardWidth is the text installer's content width: its panel is 72 columns,
// so it fits an 80×24 console with room to spare.
const wizardWidth = 70

// installerPanel frames one screen of the text installer: the step and title
// on one line, the body, an error when there is one, and the keys at the bottom.
func installerPanel(width, height int, step, title, body, inputErr, hint string) string {
	heading := theme.Title.Render(title)
	if step != "" {
		heading = theme.Dim.Render(step+" · ") + heading
	}
	parts := []string{heading, "", body}
	if inputErr != "" {
		parts = append(parts, "", theme.Danger.Render(strings.Join(wrapText(inputErr, wizardWidth-2), "\n")))
	}
	parts = append(parts, "", theme.Hint.Render(hint))
	boxed := theme.Box.Width(wizardWidth + 2).Render(lipgloss.JoinVertical(lipgloss.Left, parts...))
	if width > 0 {
		return lipgloss.Place(width, height, lipgloss.Center, lipgloss.Center, boxed)
	}
	return boxed
}

// eraseWarning says plainly what installing does to the selected drive: it is
// erased, and when YouEye is on it, that YouEye goes with everything else.
func (w applianceWizardModel) eraseWarning() string {
	target, err := w.selectedDisk()
	if err != nil {
		return "Installing erases the drive."
	}
	if _, ok := w.installed[target.Path]; ok {
		return installedEraseWarning
	}
	if w.identityWarnings[target.Path] != "" {
		return installedEraseWarning
	}
	if w.targetIsNonBlank() {
		return "This drive is not empty. Installing erases it, with everything on it."
	}
	return "Installing erases this drive."
}

const installedEraseWarning = "This drive has YouEye on it. Installing erases it, with everything on it."

func (w applianceWizardModel) diskListView(cursor int) string {
	rows := []string{theme.Dim.Render(fmt.Sprintf("Minimum %s · Recommended %s", formatBytes(applianceTargetMinBytes), formatBytes(applianceRecommendedBytes))), ""}
	for i, disk := range w.disks {
		model := strings.TrimSpace(disk.Model)
		if model == "" {
			model = "Unknown model"
		}
		rows = append(rows, theme.Row(i == cursor, shortApplianceText(model, 26)+"  "+disk.Path))
		identity := fmt.Sprintf("    %s · serial %s", formatBytes(disk.SizeBytes), shortApplianceText(disk.Serial, 28))
		rows = append(rows, theme.Dim.Render(identity))
		if contents := describeDiskContents(disk.Signatures); len(contents) > 0 {
			rows = append(rows, theme.Caution.Render("    On this drive: "+shortApplianceText(strings.Join(contents, ", "), 52)))
		} else {
			rows = append(rows, theme.Dim.Render("    Empty drive"))
		}
		if installed, ok := w.installed[disk.Path]; ok {
			rows = append(rows, theme.Dim.Render("    "+installed.label("Installed YouEye", ": ")))
		}
		if warning := w.identityWarnings[disk.Path]; warning != "" {
			rows = append(rows, theme.Caution.Render("    "+shortApplianceText(warning, 58)))
		}
		if err := w.diskCandidateError(i); err != nil {
			rows = append(rows, theme.Danger.Render("    Unavailable: "+shortApplianceText(err.Error(), 52)))
		}
		rows = append(rows, "")
	}
	return strings.TrimRight(strings.Join(rows, "\n"), "\n")
}

// fieldLine is a labelled text field; the marker shows where typing goes.
func fieldLine(label string, width int, input textinput.Model) string {
	return theme.Cursor(input.Focused()) + fmt.Sprintf("%-*s ", width, label) + input.View()
}

func (w applianceWizardModel) releaseView() string {
	rows := []string{
		fmt.Sprintf("  Release source  %s  %s", theme.Key.Render("‹ "+releaseProviderLabel(w.releaseProvider)+" ›"), theme.Dim.Render("(Left/Right)")), "",
	}
	for index, channel := range w.offeredChannels() {
		option := channelLabels[channel]
		rows = append(rows, w.radioLine(index, w.channelIndex(), option.title, option.detail))
	}
	if w.releaseProvider == defaultApplianceProvider {
		rows = append(rows, "", theme.Dim.Render(strings.Join(wrapText("For Alpha or Dev builds, choose Repository URL as the source.", wizardWidth), "\n")))
	}
	for _, key := range w.releaseInputKeys() {
		label := map[string]string{"api": "Repository URL"}[key]
		rows = append(rows, "", fieldLine(label+":", 15, w.releaseInputs[key]))
	}
	return strings.Join(rows, "\n")
}

func (w applianceWizardModel) sshView() string {
	rows := []string{
		w.radioLine(0, w.sshCur, "No SSH key", "Public-key SSH remains disabled unless added later"),
		w.radioLine(1, w.sshCur, "Paste public key", "Authorize one public key for root SSH access"),
	}
	if w.sshCur == 1 {
		rows = append(rows, "", "  "+theme.Cursor(w.sshInput.Focused())+w.sshInput.View())
	}
	return strings.Join(rows, "\n")
}

const rootPasswordStored = "Only a yescrypt hash of the root password is stored. Leave both fields empty to keep a password set before."

func (w applianceWizardModel) consoleAccessView() string {
	rows := []string{
		"The owner and admins sign in on the console (Ctrl+Alt+F2) with their",
		"YouEye ID password. Root is locked unless you set a password here.", "",
		w.toggleLine(0, "Root password", w.consoleRoot, "Advanced: for emergencies only; most people leave this off"),
	}
	if w.consoleRoot {
		rows = append(rows,
			w.toggleLine(1, "Password SSH", w.consoleSSH, "Allow SSH with a password from the local network"),
			w.cursorPrefix(2)+fmt.Sprintf("%-22s %s", "New password", w.consoleInputs[0].View()),
			w.cursorPrefix(3)+fmt.Sprintf("%-22s %s", "Confirm password", w.consoleInputs[1].View()),
		)
	}
	rows = append(rows, "", theme.Row(w.consoleCur == 4, "Save"))
	if w.consoleRoot {
		rows = append(rows, "", theme.Dim.Render(strings.Join(wrapText(rootPasswordStored, wizardWidth), "\n")))
	}
	return strings.Join(rows, "\n")
}

func (w applianceWizardModel) cursorPrefix(index int) string {
	return theme.Cursor(w.consoleCur == index)
}

func (w applianceWizardModel) toggleLine(index int, label string, enabled bool, detail string) string {
	state := theme.Dim.Render("Off")
	if enabled {
		state = theme.Key.Render("Enabled")
	}
	name := fmt.Sprintf("%-22s", label)
	if w.consoleCur == index {
		name = theme.Selected.Render(name)
	}
	return fmt.Sprintf("%s%s %s\n%s", w.cursorPrefix(index), name, state, theme.Dim.Render("    "+detail))
}

func (w applianceWizardModel) radioLine(index, cursor int, label, description string) string {
	lines := wrapText(description, wizardWidth-4)
	for i := range lines {
		lines[i] = "    " + lines[i]
	}
	return theme.Row(index == cursor, label) + "\n" + theme.Dim.Render(strings.Join(lines, "\n"))
}

// reviewRow is one "Label: value" line of the review. The labels are aligned
// on their colon, so the values form one column; long values wrap under
// themselves.
func reviewRow(label, value string) string {
	const labelWidth = 14
	lines := wrapText(value, wizardWidth-labelWidth-1)
	for i := 1; i < len(lines); i++ {
		lines[i] = strings.Repeat(" ", labelWidth+1) + lines[i]
	}
	if label != "" {
		label += ":"
	}
	return theme.Dim.Render(fmt.Sprintf("%*s", labelWidth, label)) + " " + strings.Join(lines, "\n")
}

func (w applianceWizardModel) reviewView() string {
	target, _ := w.selectedDisk()
	model := strings.TrimSpace(target.Model)
	if model == "" {
		model = "Unknown model"
	}
	rows := []string{
		reviewRow("Drive", fmt.Sprintf("%s · %s", shortApplianceText(model, 36), formatBytes(target.SizeBytes))),
		reviewRow("", fmt.Sprintf("%s · serial %s", target.Path, shortApplianceText(target.Serial, 28))),
		reviewRow("Network", networkSummary(w.choices(), w.adapters, w.link != nil)),
		reviewRow("Software", w.softwareSummary()),
	}
	// What was set under Advanced options; the defaults are not worth a row.
	if key := w.choices().SSHKey; strings.TrimSpace(key) != "" {
		rows = append(rows, reviewRow("SSH keys", sshKeySummary(key)))
	}
	if w.consolePolicy.RootPasswordHash != "" {
		rows = append(rows, reviewRow("Root password", rootPasswordSummary(w.consolePolicy)))
	}
	rows = append(rows, "")
	if err := w.verdict.refusal(); err != nil {
		rows = append(rows, theme.Danger.Render(strings.Join(wrapText(err.Error(), wizardWidth), "\n")))
		if w.verdict.Channel != "" {
			rows = append(rows, "", theme.Key.Render("U")+"  Use "+channelTitle(w.verdict.Channel))
		}
		return strings.Join(rows, "\n")
	}
	if w.offline == nil {
		rows = append(rows, theme.Dim.Render(strings.Join(wrapText(firstStartInternet, wizardWidth), "\n")))
		if w.verdict.State == "downloads" {
			rows = append(rows, theme.Dim.Render(w.verdict.Text))
		}
	}
	rows = append(rows, theme.Danger.Render(strings.Join(wrapText(w.eraseWarning(), wizardWidth), "\n")))
	return strings.Join(rows, "\n")
}

// softwareSummary is the Software row of the review and of Advanced options.
func (w applianceWizardModel) softwareSummary() string {
	if w.offline != nil {
		return w.offline.title() + " · offline installer"
	}
	return channelTitle(w.channel()) + " · " + releaseProviderLabel(w.releaseProvider)
}

// offlineReleaseText is the Software row of an offline installer's Advanced
// options, in the text wizard and the graphical installer alike.
func offlineReleaseText(o *offlineRelease) string {
	return "This installer holds " + o.title() + ". It installs without the internet; once online, the box updates itself like any other."
}

func (w applianceWizardModel) eraseView() string {
	target, _ := w.selectedDisk()
	choices := []string{theme.Row(w.eraseCur == 0, "No, go back"), theme.Row(w.eraseCur == 1, "Yes, erase and install")}
	drive := "  " + theme.Title.Render(fmt.Sprintf("%s  %s  serial %s", target.Path, target.Model, target.Serial))
	return strings.Join(append([]string{
		theme.Danger.Render(strings.Join(wrapText(w.eraseWarning(), wizardWidth), "\n")),
		"",
		drive,
		"",
		strings.Join(wrapText("Every system, setting, app and file on this drive is lost. This cannot be undone.", wizardWidth), "\n"),
		"",
	}, choices...), "\n")
}

func shortApplianceText(value string, limit int) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "unknown"
	}
	if len(value) <= limit {
		return value
	}
	if limit <= 3 {
		return value[:limit]
	}
	return value[:limit-3] + "..."
}
