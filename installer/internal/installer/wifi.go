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

type wifiAction struct {
	Action      string           `json:"action"`
	Credentials wifi.Credentials `json:"credentials,omitempty"`
}
type wifiReply struct {
	wifi.Result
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
	scan       func(context.Context) wifi.Result
	join       func(context.Context, wifi.Credentials, func(string)) (string, error)
	reset      func() error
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
func (l *liveLink) begin(parent context.Context, a wifiAction) (int, func() wifiReply) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cancel != nil {
		l.cancel()
	}
	l.generation++
	g := l.generation
	if a.Action == "join" {
		l.needsReset = true
	}
	// Looking for networks leaves a joined one alone.
	if a.Action != "scan" {
		l.selected = joinedLink{}
	}
	limit := wifi.JoinLimit
	switch a.Action {
	case "scan":
		limit = wifi.ScanLimit
		l.phase = "scanning"
	case "join":
		l.phase = "joining"
	default:
		l.phase = "resetting"
	}
	ctx, cancel := context.WithTimeout(parent, limit)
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
		case "scan":
			reply.Result = l.scan(ctx)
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
				if a.Action != "scan" {
					l.selected = selected
				}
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
