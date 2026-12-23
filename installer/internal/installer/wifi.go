package installer

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/releasecache"
)

const liveWiFi = "/run/youeye-wifi/candidate.json"

func wifiMedia(bundle verifiedApplianceBundle) bool {
	raw, err := os.ReadFile("/usr/share/youeye/wifi-manifest")
	return err == nil && bundle.ManifestSHA256 != "" && strings.TrimSpace(string(raw)) == bundle.ManifestSHA256
}

type wifiAction struct {
	Action      string           `json:"action"`
	Credentials wifi.Credentials `json:"credentials,omitempty"`
	Choices     applianceChoices `json:"choices,omitempty"`
}
type wifiReply struct {
	wifi.Result
	Error      string `json:"error,omitempty"`
	generation int
}
type checkedLink struct {
	ssid, security string
	name           string
	policy         applianceReleasePolicy
	selection      applianceInstallInput
}

func (v checkedLink) matches(c applianceChoices) bool {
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
	selected   checkedLink
	scan       func(context.Context) wifi.Result
	join       func(context.Context, wifi.Credentials, func(string)) (string, error)
	check      func(context.Context, string, applianceReleasePolicy) (applianceInstallInput, error)
	reset      func() error
}

func newLiveLink(bundle verifiedApplianceBundle, offline *offlineRelease) *liveLink {
	if !wifiMedia(bundle) || wifi.Radio("").State == "no-radio" {
		return nil
	}
	return &liveLink{scan: wifi.Scan, join: joinLive, reset: resetLive, check: func(ctx context.Context, name string, policy applianceReleasePolicy) (applianceInstallInput, error) {
		if offline != nil {
			return checkOfflineLink(ctx, name, policy, bundle, offline)
		}
		return checkRelease(ctx, name, policy, bundle)
	}}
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
func verifyLink(ctx context.Context, name string, policy applianceReleasePolicy) error {
	target, err := url.Parse(releasecache.ChannelIndexURLs(policy.Repository, policy.Channel)[0])
	if err != nil || target.Scheme != "https" || target.Hostname() == "" {
		return errors.New("Choose an HTTPS release source.")
	}
	return wifi.Check(ctx, name, target.Hostname())
}

// checkOfflineLink: the offline installer needs no release host, only a
// joined Wi-Fi with an address; the box may well have no internet.
func checkOfflineLink(ctx context.Context, name string, policy applianceReleasePolicy, bundle verifiedApplianceBundle, offline *offlineRelease) (applianceInstallInput, error) {
	input := applianceInstallInput{ReleasePolicy: policy, Operation: "erase-install", Offline: offline}
	if err := wifi.Ready(ctx, name); err != nil {
		return input, err
	}
	return prepareCoreInstallInput(ctx, input, bundle, nil, true)
}

func checkRelease(ctx context.Context, name string, policy applianceReleasePolicy, bundle verifiedApplianceBundle) (applianceInstallInput, error) {
	var input applianceInstallInput
	if err := validateApplianceReleasePolicy(policy); err != nil {
		return input, err
	}
	if err := verifyLink(ctx, name, policy); err != nil {
		return input, err
	}
	client := applianceHTTPClient()
	// A fresh transport cannot reuse a connection, proxy or cached answer
	// from Ethernet. Use only the address of the selected interface.
	dev, err := net.InterfaceByName(name)
	if err != nil {
		return input, errors.New(wifi.Reason("no-radio"))
	}
	addrs, _ := dev.Addrs()
	for _, addr := range addrs {
		ip, _, _ := net.ParseCIDR(addr.String())
		if ip.To4() == nil || !ip.IsGlobalUnicast() {
			continue
		}
		d := net.Dialer{LocalAddr: &net.TCPAddr{IP: ip.To4()}}
		client.Transport = &http.Transport{DialContext: func(ctx context.Context, _, target string) (net.Conn, error) {
			return d.DialContext(ctx, "tcp4", target)
		}, DisableKeepAlives: true}
		input.ReleasePolicy = policy
		input.Operation = "erase-install"
		input, err = prepareCoreInstallInput(ctx, input, bundle, client, true)
		if err != nil {
			var mismatch *coreMediaMismatchError
			if errors.As(err, &mismatch) {
				return input, mismatch
			}
			return input, errors.New(wifi.Reason("release"))
		}
		return input, verifyLink(ctx, name, policy)
	}
	return input, errors.New(wifi.Reason("dhcp"))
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
	joined := l.selected
	if a.Action == "join" {
		l.needsReset = true
	}
	l.selected = checkedLink{}
	limit := wifi.JoinLimit
	switch a.Action {
	case "scan":
		limit = wifi.ScanLimit
		l.phase = "scanning"
	case "join":
		l.phase = "joining"
	case "check":
		l.phase = "checking"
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
		var selected checkedLink
		var err error
		switch a.Action {
		case "scan":
			reply.Result = l.scan(ctx)
		case "join":
			selected.name, err = l.join(ctx, a.Credentials, phase)
			selected.ssid, selected.security = a.Credentials.SSID, a.Credentials.Security
		case "check":
			if !joined.matches(a.Choices) {
				err = errors.New("Join the selected Wi-Fi network first.")
				break
			}
			selected = joined
			selected.policy = a.Choices.releasePolicy()
			selected.selection, err = l.check(ctx, selected.name, selected.policy)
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
			if a.Action == "join" || a.Action == "check" {
				_ = l.reset()
			}
		}
		return reply
	}
}

func (l *liveLink) bind(c applianceChoices, cfg *installConfig, answer *applianceAnswer) error {
	if l == nil && c.Network != "wifi" {
		return nil
	}
	if l != nil {
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.phase != "" {
			return errors.New("Wait for the network check to finish.")
		}
		if c.Network != "wifi" {
			if l.needsReset || l.selected.name != "" {
				return errors.New("Switch to Ethernet first.")
			}
			return nil
		}
		v := l.selected
		if v.matches(c) && v.policy == c.releasePolicy() && v.selection.CoreRelease != nil {
			cfg.wifiInterface = v.name
			answer.CoreRelease, answer.ReleasePolicy = v.selection.CoreRelease, v.selection.ReleasePolicy
			return nil
		}
	}
	return errors.New("Join Wi-Fi and check the selected release before installing.")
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
	if !input.EraseConfirmed || input.Operation != "erase-install" || !wifiMedia(bundle) || input.CoreRelease == nil {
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
	return verifyLink(ctx, cfg.wifiInterface, input.ReleasePolicy)
}
