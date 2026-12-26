package installer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

const liveWiFi = "/run/youeye-wifi/candidate.json"

func wifiMedia(bundle verifiedApplianceBundle) bool {
	raw, err := os.ReadFile("/usr/share/youeye/wifi-manifest")
	return err == nil && bundle.ManifestSHA256 != "" && strings.TrimSpace(string(raw)) == bundle.ManifestSHA256
}

// wifiAction is "join" or "ethernet" (leave the Wi-Fi). The page also asks for
// "scan", the quiet look (look), and "status".
type wifiAction struct {
	Action      string           `json:"action"`
	Credentials wifi.Credentials `json:"credentials,omitempty"`
	// Chosen is the network chosen in the list; it stays in it while a scan
	// does not find it.
	Chosen wifi.Network `json:"chosen,omitempty"`
}
type wifiReply struct {
	Error      string `json:"error,omitempty"`
	generation int
}

// joinedLink is the Wi-Fi the installer is on. An address from the router is
// enough: the box asks for the internet at its first start, not the installer.
type joinedLink struct {
	ssid, security string
	name           string
}

func (v joinedLink) matches(c applianceChoices) bool {
	return v.name != "" && c.Network == "wifi" && v.ssid != "" && v.ssid == c.WiFiSSID && v.security == c.WiFiSecurity
}

// Both interfaces serialize radio operations here. Cancel invalidates the
// result immediately, even if a subprocess only returns after the next click.
type liveLink struct {
	mu, radio  sync.Mutex
	generation int
	cancel     context.CancelFunc
	needsReset bool
	phase      string
	selected   joinedLink
	// networks is the list both screens show; looking ends the running scan.
	networks wifi.List
	looking  context.CancelFunc
	scan     func(context.Context) wifi.Result
	join     func(context.Context, wifi.Credentials, func(string)) (string, error)
	reset    func() error
}

func newLiveLink(bundle verifiedApplianceBundle) *liveLink {
	if !wifiMedia(bundle) || wifi.Radio("").State == "no-radio" {
		return nil
	}
	return &liveLink{scan: wifi.Scan, join: joinLive, reset: resetLive}
}

func joinLive(ctx context.Context, c wifi.Credentials, phase func(string)) (string, error) {
	p, err := wifi.New(c)
	if err != nil {
		return "", err
	}
	name, err := wifi.Join(ctx, p, phase)
	if err != nil {
		return "", err
	}
	if err = writeProtectedJSON(liveWiFi, p); err != nil {
		return "", errors.New("Could not save the Wi-Fi selection.")
	}
	return name, nil
}
func resetLive() error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return wifi.Ethernet(ctx)
}
func (l *liveLink) status() string { l.mu.Lock(); defer l.mu.Unlock(); return l.phase }

// found is the list as it is.
func (l *liveLink) found() []wifi.Network {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.networks.Networks()
}

// look scans for networks beside everything else: it runs only while no action
// does, changes nothing but the list, and any action or the installation ends
// it. The answer is the list as it is then; State says what the scan found, or
// "busy" when there was none.
func (l *liveLink) look(parent context.Context, chosen wifi.Network) func() wifi.Result {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.phase != "" || l.looking != nil {
		shown := wifi.Result{State: "busy", Networks: l.networks.Networks()}
		return func() wifi.Result { return shown }
	}
	ctx, end := context.WithTimeout(parent, wifi.ScanLimit)
	l.looking = end
	return func() wifi.Result {
		defer end()
		found := wifi.Result{State: "busy"}
		l.radio.Lock()
		if ctx.Err() == nil {
			found = l.scan(ctx)
		}
		l.radio.Unlock()
		l.mu.Lock()
		defer l.mu.Unlock()
		l.looking = nil
		if errors.Is(ctx.Err(), context.Canceled) {
			found.State = "busy"
		}
		l.networks.Merge(found, chosen)
		return wifi.Result{State: found.State, Networks: l.networks.Networks()}
	}
}

// lookingText is what the Wi-Fi page says beside its list, in both installers.
// A list that is shown stays usable after a scan that failed or found nothing.
func lookingText(state string, shown int) string {
	switch {
	case state == "blocked":
		return "Wi-Fi is switched off on this machine. Check its wireless switch."
	case state == "no-radio":
		return "No Wi-Fi adapter was found."
	case shown > 0 || state == "ready":
		return ""
	case state == "scan-failed":
		return "Looking for networks did not work. Trying again…"
	case state == "no-networks":
		return "No Wi-Fi networks found yet. Still looking…"
	}
	return "Looking for networks…"
}

func (l *liveLink) begin(parent context.Context, a wifiAction) (int, func() wifiReply) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cancel != nil {
		l.cancel()
	}
	// The radio is taken below, once the scan has let go of it.
	if l.looking != nil {
		l.looking()
	}
	l.generation++
	g := l.generation
	if a.Action == "join" {
		l.needsReset = true
	}
	l.selected = joinedLink{}
	l.phase = "resetting"
	if a.Action == "join" {
		l.phase = "joining"
	}
	ctx, cancel := context.WithTimeout(parent, wifi.JoinLimit)
	l.cancel = cancel
	return g, func() wifiReply {
		defer cancel()
		l.radio.Lock()
		defer l.radio.Unlock()
		reply := wifiReply{generation: g}
		if ctx.Err() != nil {
			l.mu.Lock()
			if g == l.generation {
				l.phase = ""
			}
			l.mu.Unlock()
			reply.Error = "Wi-Fi attempt cancelled."
			return reply
		}
		phase := func(s string) {
			l.mu.Lock()
			defer l.mu.Unlock()
			if g == l.generation {
				l.phase = s
			}
		}
		var selected joinedLink
		var err error
		switch a.Action {
		case "join":
			selected.name, err = l.join(ctx, a.Credentials, phase)
			selected.ssid, selected.security = a.Credentials.SSID, a.Credentials.Security
		case "ethernet":
			err = l.reset()
		default:
			err = errors.New("Choose a network action.")
		}
		l.mu.Lock()
		if ctx.Err() != nil || g != l.generation {
			if err == nil {
				err = errors.New("Wi-Fi attempt cancelled or timed out.")
			}
		}
		if g == l.generation {
			l.phase = ""
			if err == nil {
				if a.Action == "ethernet" {
					l.needsReset = false
				}
				l.selected = selected
			}
		}
		l.mu.Unlock()
		if err != nil {
			reply.Error = err.Error()
			if a.Action == "join" && l.reset() == nil {
				l.mu.Lock()
				if g == l.generation {
					l.needsReset = false
				}
				l.mu.Unlock()
			}
		}
		return reply
	}
}

func (l *liveLink) bind(c applianceChoices, cfg *installConfig) error {
	if l == nil {
		if c.Network == "wifi" {
			return errors.New("This machine has no Wi-Fi.")
		}
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.looking != nil {
		// Only a scan may hold the radio here: end it and wait until it is free.
		l.looking()
		l.mu.Unlock()
		l.radio.Lock()
		l.radio.Unlock()
		l.mu.Lock()
	}
	if l.phase != "" {
		return errors.New("Wait for the Wi-Fi to finish.")
	}
	if c.Network != "wifi" {
		if l.needsReset || l.selected.name != "" {
			return errors.New("Leave the Wi-Fi first: choose the network again.")
		}
		return nil
	}
	if !l.selected.matches(c) {
		return errors.New("Join the Wi-Fi before installing.")
	}
	cfg.wifiInterface = l.selected.name
	return nil
}

func (s *installerServer) handleWiFi(w http.ResponseWriter, r *http.Request) {
	var a wifiAction
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if dec.Decode(&a) != nil {
		writeServeError(w, 400, errors.New("Invalid network request."))
		return
	}
	s.mu.Lock()
	l := s.inventory.link
	if s.readyForChoices() != nil || l == nil {
		s.mu.Unlock()
		writeServeError(w, 409, errors.New("Wi-Fi is unavailable."))
		return
	}
	if a.Action == "status" {
		s.mu.Unlock()
		writeServeJSON(w, 200, map[string]string{"phase": l.status()})
		return
	}
	if a.Action == "scan" {
		run := l.look(r.Context(), a.Chosen)
		s.mu.Unlock()
		found := run()
		writeServeJSON(w, 200, map[string]any{"state": found.State, "networks": found.Networks, "text": lookingText(found.State, len(found.Networks))})
		return
	}
	_, run := l.begin(r.Context(), a)
	s.mu.Unlock()
	reply := run()
	if reply.Error != "" {
		writeServeError(w, 422, errors.New(reply.Error))
		return
	}
	writeServeJSON(w, 200, reply)
}

func validateLiveCandidate(cfg installConfig, input applianceInstallInput, bundle verifiedApplianceBundle) error {
	if !input.EraseConfirmed || input.Operation != "erase-install" || !wifiMedia(bundle) {
		return errors.New("Use a Wi-Fi capable System image and confirm the installation.")
	}
	info, err := os.Lstat(liveWiFi)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return errors.New("Join Wi-Fi again.")
	}
	raw, err := os.ReadFile(liveWiFi)
	var p wifi.Profile
	if err != nil || json.Unmarshal(raw, &p) != nil || p.Schema != "youeye.wifi.v1" || p.MAC == "" || p.Validate() != nil || wifi.Radio(p.MAC).Adapter != cfg.wifiInterface {
		return errors.New("The selected Wi-Fi adapter changed.")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return wifi.Ready(ctx, cfg.wifiInterface)
}
