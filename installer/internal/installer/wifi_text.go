package installer

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

type wifiForm struct {
	generation       int
	busy             bool
	action, progress string
	list             []wifi.Network
	cursor           int
	editing          bool
	ssid, password   textinput.Model
	security         string
}
type wifiTick int

func wifiTimer(g int) tea.Cmd {
	return tea.Tick(250*time.Millisecond, func(time.Time) tea.Msg { return wifiTick(g) })
}
func (w applianceWizardModel) wifiStart(a wifiAction) (applianceWizardModel, tea.Cmd) {
	g, run := w.link.begin(context.Background(), a)
	f := &w.wireless
	f.action, f.generation, f.busy, f.progress = a.Action, g, true, w.link.status()
	w.inputErr = ""
	return w, tea.Batch(func() tea.Msg { return run() }, wifiTimer(g))
}
func (w applianceWizardModel) wifiProgress(tick wifiTick) (applianceWizardModel, tea.Cmd) {
	if !w.wireless.busy || int(tick) != w.wireless.generation {
		return w, nil
	}
	w.wireless.progress = w.link.status()
	return w, wifiTimer(int(tick))
}
func (w applianceWizardModel) cancelWiFi() (applianceWizardModel, tea.Cmd) {
	w.stage = applianceWizardNetwork
	w.wireless = wifiForm{}
	return w.wifiStart(wifiAction{Action: "ethernet"})
}
func (w applianceWizardModel) wifiResult(r wifiReply) (applianceWizardModel, tea.Cmd) {
	f := &w.wireless
	if !f.busy || r.generation != f.generation {
		return w, nil
	}
	f.busy = false
	if r.Error != "" {
		w.inputErr = r.Error + " Retry or press Esc for Ethernet."
		if f.action == "check" {
			w.stage = applianceWizardNetwork
		}
		return w, nil
	}
	switch f.action {
	case "scan":
		f.list, f.cursor, f.editing = r.Networks, 0, false
		if r.State != "ready" {
			w.inputErr = wifi.Reason(r.State)
		}
	case "join":
		w.stage = applianceWizardRelease
	case "check":
		w.stage = applianceWizardSSH
	case "ethernet":
		w.networkCur = 0
		w.wireless = wifiForm{}
	}
	return w, nil
}
func (w applianceWizardModel) wifiKey(key tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	f := &w.wireless
	if key.String() == "esc" {
		return w.cancelWiFi()
	}
	if f.busy {
		return w, nil
	}
	w.inputErr = ""
	if !f.editing {
		switch key.String() {
		case "r":
			return w.wifiStart(wifiAction{Action: "scan"})
		case "up":
			if f.cursor > 0 {
				f.cursor--
			}
		case "down":
			if f.cursor < len(f.list) {
				f.cursor++
			}
		case "enter":
			f.editing = true
			f.ssid, f.password = textinput.New(), textinput.New()
			f.ssid.Width, f.password.Width = 34, 34
			f.password.EchoMode = textinput.EchoPassword
			f.security = ""
			if f.cursor < len(f.list) {
				n := f.list[f.cursor]
				f.ssid.SetValue(n.SSID)
				f.security = n.Security
				return w, f.password.Focus()
			}
			return w, f.ssid.Focus()
		}
		return w, nil
	}
	switch key.String() {
	case "ctrl+r":
		f.password.Reset()
		f.editing = false
		return w.wifiStart(wifiAction{Action: "scan"})
	case "tab", "shift+tab", "enter":
		if f.ssid.Focused() {
			f.ssid.Blur()
			return w, f.password.Focus()
		}
		if key.String() != "enter" {
			f.security = ""
			f.password.Blur()
			return w, f.ssid.Focus()
		}
		c := wifi.Credentials{SSID: f.ssid.Value(), Password: f.password.Value(), Security: f.security}
		f.password.Reset()
		if err := c.Validate(); err != nil {
			w.inputErr = err.Error()
			return w, nil
		}
		return w.wifiStart(wifiAction{Action: "join", Credentials: c})
	}
	var cmd tea.Cmd
	if f.ssid.Focused() {
		f.ssid, cmd = f.ssid.Update(key)
	} else {
		f.password, cmd = f.password.Update(key)
	}
	return w, cmd
}
func (f wifiForm) view() string {
	if f.busy {
		switch f.progress {
		case "scanning":
			return "Looking for Wi-Fi networks…"
		case "resetting":
			return "Switching to Ethernet…"
		case "checking":
			return "Checking the selected release over Wi-Fi…"
		case "dhcp", "route":
			return "Getting an IPv4 address and a route…"
		default:
			return "Joining Wi-Fi…"
		}
	}
	if f.editing {
		return strings.Join([]string{"WPA2 or WPA3 Personal", fieldLine("Network name", 14, f.ssid), fieldLine("Password", 14, f.password), "Tab change field · Enter join · Ctrl+R change network"}, "\n")
	}
	rows := []string{"Wi-Fi · Up/Down select · Enter choose · R rescan"}
	for i := max(0, f.cursor-4); i <= len(f.list) && len(rows) <= 6; i++ {
		label := "Hidden network"
		if i < len(f.list) {
			n := f.list[i]
			label = fmt.Sprintf("%-32s  %s  %d dBm", n.SSID, n.Security, n.Signal)
		}
		rows = append(rows, localCursor(f.cursor, i)+label)
	}
	return strings.Join(rows, "\n")
}
