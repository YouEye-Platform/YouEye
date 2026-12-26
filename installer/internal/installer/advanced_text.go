package installer

import (
	"fmt"
	"strings"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

// The text installer's Advanced options, opened from the review: a short list
// of what most people never change, each row with its present value and its
// own page. There Enter saves and Esc drops the change.

var optionRows = []struct {
	stage applianceWizardStage
	title string
}{
	{applianceWizardRelease, "Software"},
	{applianceWizardSSH, "SSH keys"},
	{applianceWizardConsoleAccess, "Root password"},
	{applianceWizardNetwork, "Network"},
}

// optionValues are what the Software, SSH and root password pages change in
// place; Back puts them back. The network page works on a draft of its own.
type optionValues struct {
	releaseCur              int
	releaseProvider         string
	repository              string
	sshCur                  int
	sshKey                  string
	consoleRoot, consoleSSH bool
}

func (w applianceWizardModel) optionValues() optionValues {
	return optionValues{
		releaseCur: w.releaseCur, releaseProvider: w.releaseProvider, repository: w.releaseInputs["api"].Value(),
		sshCur: w.sshCur, sshKey: w.sshInput.Value(), consoleRoot: w.consoleRoot, consoleSSH: w.consoleSSH,
	}
}

// firstOption is the first row with a page: an offline installer's Software
// row only says what the installer carries.
func (w applianceWizardModel) firstOption() int {
	if w.offline != nil {
		return 1
	}
	return 0
}

func (w applianceWizardModel) openOptions() (applianceWizardModel, tea.Cmd) {
	w.stage, w.inputErr = applianceWizardOptions, ""
	w.optionCur = w.firstOption()
	return w, nil
}

func (w applianceWizardModel) handleOptionsKey(key string) (applianceWizardModel, tea.Cmd) {
	switch key {
	case "up", "k":
		w.optionCur = max(w.firstOption(), w.optionCur-1)
	case "down", "j":
		w.optionCur = min(len(optionRows)-1, w.optionCur+1)
	case "esc":
		return w.openReview()
	case "enter", " ":
		stage := optionRows[w.optionCur].stage
		if stage == applianceWizardNetwork {
			return w.openNetwork()
		}
		w.before = w.optionValues()
		w.stage, w.inputErr = stage, ""
		switch {
		case stage == applianceWizardSSH && w.sshCur == 1:
			return w, w.sshInput.Focus()
		case stage == applianceWizardConsoleAccess:
			w.consoleCur = 0
		}
	}
	return w, nil
}

// saveOption keeps the open page's change and returns to the list.
func (w applianceWizardModel) saveOption() applianceWizardModel {
	w.blurReleaseInputs()
	w.sshInput.Blur()
	w.blurConsoleInputs()
	for index := range w.consoleInputs {
		w.consoleInputs[index].SetValue("")
	}
	w.stage, w.inputErr = applianceWizardOptions, ""
	return w
}

// dropOption returns to the list with what was there before.
func (w applianceWizardModel) dropOption() (applianceWizardModel, tea.Cmd) {
	was := w.before
	w.releaseCur, w.releaseProvider = was.releaseCur, was.releaseProvider
	repository := w.releaseInputs["api"]
	repository.SetValue(was.repository)
	w.releaseInputs["api"] = repository
	w.sshCur = was.sshCur
	w.sshInput.SetValue(was.sshKey)
	w.consoleRoot, w.consoleSSH = was.consoleRoot, was.consoleSSH
	return w.saveOption(), nil
}

func (w applianceWizardModel) optionsView() string {
	values := map[applianceWizardStage]string{
		applianceWizardRelease:       w.softwareSummary(),
		applianceWizardSSH:           sshKeySummary(w.choices().SSHKey),
		applianceWizardConsoleAccess: rootPasswordSummary(w.consolePolicy),
		applianceWizardNetwork:       networkSummary(w.choices(), w.adapters, w.link != nil),
	}
	rows := []string{theme.Dim.Render("Most people change nothing here."), ""}
	for index, option := range optionRows {
		if index < w.firstOption() {
			lines := wrapText(offlineReleaseText(w.offline), wizardWidth-18)
			rows = append(rows, fmt.Sprintf("  %-14s  %s", option.title, strings.Join(lines, "\n"+strings.Repeat(" ", 18))), "")
			continue
		}
		rows = append(rows, theme.Row(index == w.optionCur, fmt.Sprintf("%-14s  %s", option.title, values[option.stage])))
	}
	return strings.Join(rows, "\n")
}

// sshKeySummary is the SSH keys row, the same in both installers.
func sshKeySummary(key string) string {
	key = strings.TrimSpace(key)
	if key == "" {
		return "None"
	}
	if len(key) > 32 {
		key = key[:32] + "…"
	}
	return "Public key " + key
}

// The network page: the port, an automatic or a fixed address, and Wi-Fi
// although a cable is in.

// networkModes are the rows of the page.
var networkModes = []string{"dhcp", "static", "wifi"}

type portForm struct {
	cur  int    // row in networkModes
	port string // MAC, or "" for whichever port has the cable
}

func (w applianceWizardModel) openNetwork() (applianceWizardModel, tea.Cmd) {
	w.stage, w.inputErr = applianceWizardNetwork, ""
	w.ports = portForm{port: w.port}
	for index, mode := range networkModes {
		if mode == w.network {
			w.ports.cur = index
		}
	}
	for index := range w.networkInputs {
		w.networkInputs[index].SetValue(w.fixed[index])
	}
	if w.network == "static" {
		return w, w.focusNetworkInput(0)
	}
	return w, nil
}

func (w applianceWizardModel) networkPageModes() int {
	if w.link == nil {
		return len(networkModes) - 1
	}
	return len(networkModes)
}

func (w applianceWizardModel) handleNetworkKey(msg tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	static := networkModes[w.ports.cur] == "static"
	switch key := msg.String(); key {
	case "a":
		// The next port, and after the last one whichever has the cable.
		next := 0
		for index, adapter := range w.adapters {
			if adapter.MAC == w.ports.port {
				next = index + 1
			}
		}
		if next < len(w.adapters) {
			w.ports.port = w.adapters[next].MAC
		} else {
			w.ports.port = ""
		}
		w.inputErr = ""
	case "up", "down":
		step := 1
		if key == "up" {
			step = -1
		}
		w.ports.cur = max(0, min(w.networkPageModes()-1, w.ports.cur+step))
		w.inputErr = ""
		w.blurNetworkInputs()
		if networkModes[w.ports.cur] == "static" {
			return w, w.focusNetworkInput(0)
		}
	case "tab", "shift+tab":
		if static {
			step := 1
			if key == "shift+tab" {
				step = len(w.networkInputs) - 1
			}
			return w, w.focusNetworkInput((w.networkFocus + step) % len(w.networkInputs))
		}
	case "esc":
		w.blurNetworkInputs()
		w.stage, w.inputErr = applianceWizardOptions, ""
	case "enter":
		return w.saveNetwork()
	default:
		if static {
			w.inputErr = ""
			var cmd tea.Cmd
			w.networkInputs[w.networkFocus], cmd = w.networkInputs[w.networkFocus].Update(msg)
			return w, cmd
		}
	}
	return w, nil
}

func (w applianceWizardModel) saveNetwork() (applianceWizardModel, tea.Cmd) {
	mode := networkModes[w.ports.cur]
	if mode == "wifi" {
		return w.openWiFi(applianceWizardNetwork)
	}
	saved := w
	saved.network, saved.port = mode, w.ports.port
	if mode == "static" {
		for index := range saved.fixed {
			saved.fixed[index] = strings.TrimSpace(w.networkInputs[index].Value())
		}
	}
	if _, err := saved.currentAnswer(true, checkTransactionID); err != nil {
		w.inputErr = err.Error()
		return w, nil
	}
	saved.blurNetworkInputs()
	saved.stage, saved.inputErr = applianceWizardOptions, ""
	if w.network == "wifi" {
		// Leaves the joined Wi-Fi, so the installer is on the cable again.
		saved.stage, saved.wifiFrom, saved.wireless = applianceWizardWiFi, applianceWizardNetwork, w.newWiFiForm()
		saved, cmd := saved.wifiStart(wifiAction{Action: "ethernet"})
		saved.network, saved.wireless.leaving = mode, true
		return saved, cmd
	}
	return saved, nil
}

func (w applianceWizardModel) networkView() string {
	rows := []string{
		w.radioLine(0, w.ports.cur, "Network cable, automatic address", "The router gives the box its address"),
		w.radioLine(1, w.ports.cur, "Network cable, fixed address", "Set address, gateway and DNS yourself"),
	}
	if w.link != nil {
		rows = append(rows, w.radioLine(2, w.ports.cur, "Wi-Fi", "WPA2 or WPA3 Personal"))
	}
	if networkModes[w.ports.cur] == "wifi" {
		return strings.Join(rows, "\n")
	}
	rows = append(rows, "", fmt.Sprintf("  Port  %s  %s", portLabel(w.adapters, w.ports.port), theme.Dim.Render("(")+theme.Key.Render("A")+theme.Dim.Render(" to change)")))
	if networkModes[w.ports.cur] == "static" {
		rows = append(rows, "")
		for i, label := range []string{"Address/CIDR", "Gateway", "DNS"} {
			rows = append(rows, "  "+fieldLine(label+":", 13, w.networkInputs[i]))
		}
	}
	return strings.Join(rows, "\n")
}

// portLabel names a wired port and says whether its cable is in.
func portLabel(adapters []applianceNetworkAdapter, mac string) string {
	if mac == "" {
		return "Whichever has the cable"
	}
	for _, adapter := range adapters {
		if adapter.MAC != mac {
			continue
		}
		state := "no cable"
		if adapter.Carrier {
			state = "cable plugged in"
		}
		return adapter.Name + ", " + state
	}
	return mac
}

// networkSummary is the Network row of the review and of Advanced options, the
// same in both installers.
func networkSummary(c applianceChoices, adapters []applianceNetworkAdapter, radio bool) string {
	switch c.Network {
	case "wifi":
		return "Wi-Fi (" + c.WiFiSSID + ")"
	case "static":
		return "Fixed address " + strings.TrimSpace(c.Address)
	}
	for _, adapter := range adapters {
		if c.AdapterMAC != "" && adapter.MAC != c.AdapterMAC {
			continue
		}
		name := "Network cable"
		if c.AdapterMAC != "" {
			name += ", port " + adapter.Name
		}
		if adapter.Carrier {
			return name
		}
		if c.AdapterMAC != "" {
			return name + " (not plugged in yet)"
		}
	}
	if c.AdapterMAC != "" {
		return "Network cable, port " + c.AdapterMAC + " (not plugged in yet)"
	}
	if radio {
		return "Set up later on the box's screen"
	}
	return "Network cable (not plugged in yet)"
}
