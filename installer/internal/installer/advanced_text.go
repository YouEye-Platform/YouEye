package installer

import (
	"fmt"
	"strings"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

// The text installer's advanced network settings, opened from the review:
// the port, an automatic or a fixed address, and Wi-Fi although a cable is in.
// Nobody has to see it.

// networkModes are the rows of the page.
var networkModes = []string{"dhcp", "static", "wifi"}

type advancedForm struct {
	cur  int    // row in networkModes
	port string // MAC, or "" for whichever port has the cable
}

func (w applianceWizardModel) openAdvanced() (applianceWizardModel, tea.Cmd) {
	w.stage, w.inputErr = applianceWizardAdvanced, ""
	w.advanced = advancedForm{port: w.port}
	for index, mode := range networkModes {
		if mode == w.network {
			w.advanced.cur = index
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

func (w applianceWizardModel) advancedModes() int {
	if w.link == nil {
		return len(networkModes) - 1
	}
	return len(networkModes)
}

func (w applianceWizardModel) handleAdvancedKey(msg tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	static := networkModes[w.advanced.cur] == "static"
	switch key := msg.String(); key {
	case "a":
		// The next port, and after the last one whichever has the cable.
		next := 0
		for index, adapter := range w.adapters {
			if adapter.MAC == w.advanced.port {
				next = index + 1
			}
		}
		if next < len(w.adapters) {
			w.advanced.port = w.adapters[next].MAC
		} else {
			w.advanced.port = ""
		}
		w.inputErr = ""
	case "up", "down":
		step := 1
		if key == "up" {
			step = -1
		}
		w.advanced.cur = max(0, min(w.advancedModes()-1, w.advanced.cur+step))
		w.inputErr = ""
		w.blurNetworkInputs()
		if networkModes[w.advanced.cur] == "static" {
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
		w.stage, w.inputErr = applianceWizardReview, ""
	case "enter":
		return w.saveAdvanced()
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

func (w applianceWizardModel) saveAdvanced() (applianceWizardModel, tea.Cmd) {
	mode := networkModes[w.advanced.cur]
	if mode == "wifi" {
		return w.openWiFi(applianceWizardAdvanced)
	}
	saved := w
	saved.network, saved.port = mode, w.advanced.port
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
	saved.stage, saved.inputErr = applianceWizardReview, ""
	if w.network == "wifi" {
		// Leaves the joined Wi-Fi, so the installer is on the cable again.
		saved.stage, saved.wifiFrom, saved.wireless = applianceWizardWiFi, applianceWizardAdvanced, wifiForm{}
		saved, cmd := saved.wifiStart(wifiAction{Action: "ethernet"})
		saved.network, saved.wireless.leaving = mode, true
		return saved, cmd
	}
	return saved, nil
}

func (w applianceWizardModel) advancedView() string {
	rows := []string{
		w.radioLine(0, w.advanced.cur, "Network cable, automatic address", "The router gives the box its address"),
		w.radioLine(1, w.advanced.cur, "Network cable, fixed address", "Set address, gateway and DNS yourself"),
	}
	if w.link != nil {
		rows = append(rows, w.radioLine(2, w.advanced.cur, "Wi-Fi", "WPA2 or WPA3 Personal"))
	}
	if networkModes[w.advanced.cur] == "wifi" {
		return strings.Join(rows, "\n")
	}
	rows = append(rows, "", fmt.Sprintf("  Port  %s  %s", portLabel(w.adapters, w.advanced.port), theme.Dim.Render("(")+theme.Key.Render("A")+theme.Dim.Render(" to change)")))
	if networkModes[w.advanced.cur] == "static" {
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

// networkSummary is the review's Network row, the same in both installers.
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
