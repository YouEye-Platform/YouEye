package installer

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

// The text installer's Wi-Fi page. It comes after the drive when no cable is
// plugged in and the machine has a radio, and from Advanced
// options when the owner wants Wi-Fi although there is a cable.

type wifiForm struct {
	generation       int
	busy             bool
	action, progress string
	// leaving: the running "ethernet" action goes on to the next page when it
	// is done, instead of staying here.
	leaving bool
	// list is refreshed while the page is open; note is what is said about it.
	// The row under the cursor stays the same one. moved: the person has moved
	// the cursor, so the first networks do not take it.
	list           []wifi.Network
	note           string
	cursor         int
	moved          bool
	editing        bool
	ssid, password textinput.Model
	security       string
}

type wifiTick int

type (
	lookResult struct {
		serial int
		found  wifi.Result
	}
	lookDue int
)

// lookRetry is the pause while the list may not be refreshed.
const lookRetry = time.Second

type wifiRow struct {
	kind    string // joined, choose, network, hidden, without
	label   string
	network wifi.Network
}

func wifiTimer(g int) tea.Cmd {
	return tea.Tick(250*time.Millisecond, func(time.Time) tea.Msg { return wifiTick(g) })
}

// openWiFi shows the page and looks for networks, unless one is joined already.
func (w applianceWizardModel) openWiFi(from applianceWizardStage) (applianceWizardModel, tea.Cmd) {
	w.stage, w.wifiFrom, w.inputErr = applianceWizardWiFi, from, ""
	w.wireless = w.newWiFiForm()
	if w.network == "wifi" {
		return w, nil
	}
	return w.startLooking()
}

// newWiFiForm starts from the networks found before, if any.
func (w applianceWizardModel) newWiFiForm() wifiForm {
	list := w.link.found()
	return wifiForm{list: list, note: lookingText("", len(list))}
}

// leaveWiFi goes on with whatever was chosen on the page.
func (w applianceWizardModel) leaveWiFi() (applianceWizardModel, tea.Cmd) {
	w = w.closeWiFi()
	if w.wifiFrom == applianceWizardNetwork {
		w.stage = applianceWizardOptions
		return w, nil
	}
	return w.openReview()
}

// closeWiFi forgets the page; nothing looks for networks any more.
func (w applianceWizardModel) closeWiFi() applianceWizardModel {
	w.lookSerial++
	if w.endLook != nil {
		w.endLook()
		w.endLook = nil
	}
	w.wireless, w.inputErr = wifiForm{}, ""
	return w
}

// startLooking begins the refreshing of the list, at once.
func (w applianceWizardModel) startLooking() (applianceWizardModel, tea.Cmd) {
	w.lookSerial++
	return w.look()
}

func lookAgain(serial int, pause time.Duration) tea.Cmd {
	return tea.Tick(pause, func(time.Time) tea.Msg { return lookDue(serial) })
}

// look refreshes the list once. Nothing is looked for during an action, while a
// name or password is being typed, or when the installer is on a Wi-Fi.
func (w applianceWizardModel) look() (applianceWizardModel, tea.Cmd) {
	f, serial := w.wireless, w.lookSerial
	if w.network == "wifi" {
		return w, nil
	}
	if f.busy || f.editing {
		return w, lookAgain(serial, lookRetry)
	}
	ctx, end := context.WithCancel(context.Background())
	w.endLook = end
	run := w.link.look(ctx, w.rowAtCursor().network)
	return w, func() tea.Msg {
		defer end()
		return lookResult{serial: serial, found: run()}
	}
}

func (w applianceWizardModel) looked(msg lookResult) (applianceWizardModel, tea.Cmd) {
	if msg.serial != w.lookSerial {
		return w, nil
	}
	f := &w.wireless
	if msg.found.State == "busy" {
		return w, lookAgain(msg.serial, lookRetry)
	}
	at := w.rowAtCursor()
	f.list = msg.found.Networks
	if at.kind == "network" && !slices.ContainsFunc(f.list, at.network.Same) {
		// The scan began before this network was chosen and drops it: it stays.
		f.list = append(f.list, at.network)
	}
	f.note = lookingText(msg.found.State, len(f.list))
	if f.cursor = 0; f.moved || f.editing || at.kind == "network" {
		for index, row := range w.wifiRows() {
			if row.kind == at.kind && row.network.Same(at.network) {
				f.cursor = index
			}
		}
	}
	return w, lookAgain(msg.serial, wifi.ScanAgain)
}

func (w applianceWizardModel) rowAtCursor() wifiRow {
	rows := w.wifiRows()
	return rows[min(w.wireless.cursor, len(rows)-1)]
}

func (w applianceWizardModel) wifiStart(a wifiAction) (applianceWizardModel, tea.Cmd) {
	// The joined network, if any, is gone from here on.
	if w.network == "wifi" {
		w.network = "dhcp"
	}
	w.joined = wifi.Credentials{}
	if a.Action == "join" {
		w.wireless.ssid.Blur()
		w.wireless.password.Blur()
	}
	g, run := w.link.begin(context.Background(), a)
	f := &w.wireless
	f.action, f.generation, f.busy, f.leaving, f.progress = a.Action, g, true, false, w.link.status()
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

func (w applianceWizardModel) wifiResult(r wifiReply) (applianceWizardModel, tea.Cmd) {
	f := &w.wireless
	if !f.busy || r.generation != f.generation {
		return w, nil
	}
	f.busy = false
	if r.Error != "" {
		w.inputErr = r.Error
		var focus tea.Cmd
		if f.action == "join" {
			// A hidden network's name stays; only its password is asked again.
			if f.editing = f.security == ""; f.editing {
				focus = f.password.Focus()
			}
		}
		w, cmd := w.startLooking()
		return w, tea.Batch(focus, cmd)
	}
	switch f.action {
	case "join":
		w.network, w.joined = "wifi", wifi.Credentials{SSID: f.ssid.Value(), Security: f.security}
		return w.leaveWiFi()
	case "ethernet":
		if f.leaving {
			return w.leaveWiFi()
		}
		f.editing = false
		return w.startLooking()
	}
	return w, nil
}

func (w applianceWizardModel) wifiRows() []wifiRow {
	if w.network == "wifi" {
		return []wifiRow{
			{kind: "joined", label: "Continue with " + w.joined.SSID},
			{kind: "choose", label: "Choose another network"},
			{kind: "without", label: "Continue without Wi-Fi"},
		}
	}
	rows := make([]wifiRow, 0, len(w.wireless.list)+2)
	for _, n := range w.wireless.list {
		rows = append(rows, wifiRow{kind: "network", network: n, label: fmt.Sprintf("%-32s  %-9s  %s", n.SSID, n.Security, wifiStrength(n.Signal))})
	}
	return append(rows,
		wifiRow{kind: "hidden", label: "Another network (hidden name)"},
		wifiRow{kind: "without", label: "Continue without Wi-Fi"})
}

// wifiStrength is a signal in words; the graphical installer uses the same.
func wifiStrength(dBm int) string {
	switch {
	case dBm >= -60:
		return "strong"
	case dBm >= -72:
		return "good"
	}
	return "weak"
}

func (w applianceWizardModel) wifiKey(key tea.KeyMsg) (applianceWizardModel, tea.Cmd) {
	f := &w.wireless
	if key.String() == "esc" {
		switch {
		case f.busy && f.action == "join":
			// Stops the attempt and puts the ports back; the page stays.
			return w.wifiStart(wifiAction{Action: "ethernet"})
		case f.busy && f.action == "ethernet":
			return w, nil
		case f.editing:
			f.password.Reset()
			f.editing = false
			w.inputErr = ""
			return w, nil
		}
		w = w.closeWiFi()
		w.stage = w.wifiFrom
		return w, nil
	}
	if f.busy {
		return w, nil
	}
	w.inputErr = ""
	if !f.editing {
		rows := w.wifiRows()
		switch key.String() {
		case "up", "k":
			f.cursor, f.moved = max(0, f.cursor-1), true
		case "down", "j":
			f.cursor, f.moved = min(len(rows)-1, f.cursor+1), true
		case "enter":
			row := rows[min(f.cursor, len(rows)-1)]
			switch row.kind {
			case "joined":
				return w.leaveWiFi()
			case "choose":
				// Leaves the joined one; the list follows.
				w.wireless = w.newWiFiForm()
				return w.wifiStart(wifiAction{Action: "ethernet"})
			case "without":
				w, cmd := w.wifiStart(wifiAction{Action: "ethernet"})
				w.wireless.leaving = true
				return w, cmd
			}
			f.editing = true
			f.ssid, f.password = textinput.New(), textinput.New()
			f.ssid.Width, f.password.Width = 34, 34
			f.password.EchoMode = textinput.EchoPassword
			styleTextInput(&f.ssid)
			styleTextInput(&f.password)
			f.ssid.SetValue(row.network.SSID)
			f.security = row.network.Security
			if row.kind == "network" {
				return w, f.password.Focus()
			}
			return w, f.ssid.Focus()
		}
		return w, nil
	}
	switch key.String() {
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

// wifiIntro says why the page is there, and that a cable makes it optional.
func wifiIntro(cable bool) string {
	if cable {
		return "A network cable is plugged in, so Wi-Fi is optional."
	}
	return "No network cable is plugged in. Choose a Wi-Fi, or plug in a cable."
}

func (w applianceWizardModel) wifiView() (body, hint string) {
	f := w.wireless
	if f.busy {
		words := "Joining the Wi-Fi…"
		switch f.progress {
		case "resetting":
			words = "Leaving the Wi-Fi…"
		case "dhcp", "route":
			words = "Getting an address from the router…"
		}
		return theme.Body.Render(words), "Esc stop"
	}
	if f.editing {
		return strings.Join([]string{
			fieldLine("Network name", 14, f.ssid),
			fieldLine("Password", 14, f.password),
		}, "\n"), "Tab change field · Enter join · Esc other networks"
	}
	list := w.wifiRows()
	rows := []string{}
	if list[0].kind == "joined" {
		rows = append(rows, "The installer is on "+w.joined.SSID+". The box joins it at its first start.", "")
	} else {
		rows = append(rows, wifiIntro(cableIn(w.adapters)), "")
	}
	if f.note != "" && list[0].kind != "joined" {
		rows = append(rows, f.note, "")
	}
	// Eight rows at a time; "Continue without Wi-Fi" always stays in sight.
	last := len(list) - 1
	cursor := min(f.cursor, last)
	first := max(0, min(cursor, last-1)-6)
	for i := first; i < last && i < first+7; i++ {
		rows = append(rows, theme.Row(i == cursor, list[i].label))
	}
	rows = append(rows, theme.Row(cursor == last, list[last].label))
	return strings.Join(rows, "\n"), "Up/Down select · Enter choose · Esc back"
}
