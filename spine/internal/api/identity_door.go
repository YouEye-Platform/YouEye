package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// YouEye ID's narrow door to Spine.
//
// YouEye ID in its own container (youeye-id) gets no Incus certificate, no data
// folder and not Spine's control socket. What sign-in still needs from the host
// comes through this second socket, which answers only these reads:
//
//	GET /api/health                  the same answer as the control socket's
//	GET /api/config                  the settings sign-in reads (an allow-list of youeye.yaml)
//	GET /api/identity/peers          Caddy's addresses and the host's bridge addresses (per-address sign-in limits)
//	GET /api/identity/apps           the forward-auth apps' addresses (where a sign-in may return to)
//	GET /api/identity/database-pause whether the System update is moving the platform database
//	GET /api/identity/branding       the dashboard's name and name style for the sign-in page (Spine asks the
//	                                 dashboard with the bridge token, which stays on the host)
//	POST /api/identity/app-launch-permissions
//	                                 an app's launch permissions for the consent page, and the person's
//	                                 choice on it, passed to the dashboard (the same fields, nothing else)
//
// YouEye ID's database login is not here: Spine writes its own login (not the platform's) into youeye-id
// (identityhost.DatabaseURLFile). Every other path is 404 and every other method 405. The one write is the consent YouEye ID itself asks the
// person for; nothing here changes the box's settings, containers or apps.

// identityConfigKeys are the youeye.yaml keys YouEye ID reads (lib/identity, the
// login, consent, sign-out and error pages).
var identityConfigKeys = map[string]bool{
	"site_name": true, "domain": true, "subdomains": true, "setup_completed": true, "language": true, "identity": true,
}

// identityConfigExtraKeys are the Control Panel's own settings (youeye.yaml
// `extra`) the login page reads.
var identityConfigExtraKeys = map[string]bool{"site_name_style": true}

// identityDoorDeps are what the door reads; tests replace them.
type identityDoorDeps struct {
	health     http.HandlerFunc
	loadConfig func() (*YouEyeConfig, error)
	incusQuery func(ctx context.Context, path string) ([]byte, error)
	// hostAddresses reads the host's addresses on the named interfaces (nil: the host's).
	hostAddresses func(names []string) map[string][]string
	dataRoot      string
	dbPaused      func(dataRoot string) (bool, error)
	installedUID  int
	branding      func(ctx context.Context) (identityBranding, error)
	// dashboard sends one bridge call to the dashboard: path, JSON body; it returns the status and body.
	dashboard func(ctx context.Context, method, path string, body []byte) (int, []byte, error)
}

func (s *Server) identityDoorHandler() http.Handler {
	return newIdentityDoor(identityDoorDeps{
		health:       s.handleHealth,
		loadConfig:   loadYouEyeConfig,
		incusQuery:   incusQueryJSON,
		dataRoot:     identityplace.DataRoot,
		dbPaused:     systemupdate.PlatformDatabasePaused,
		installedUID: 0,
		branding:     dashboardBranding,
		dashboard:    dashboardBridgeCall,
	})
}

func newIdentityDoor(d identityDoorDeps) http.Handler {
	mux := http.NewServeMux()
	peers := newIdentityPeerReader(d.incusQuery)
	if d.hostAddresses != nil {
		peers.hostAddresses = d.hostAddresses
	}
	get := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("/api/health", get(d.health))
	mux.HandleFunc("/api/config", get(func(w http.ResponseWriter, r *http.Request) {
		cfg, err := d.loadConfig()
		if err != nil {
			errorResponse(w, "settings unavailable", http.StatusInternalServerError)
			return
		}
		jsonResponse(w, identityConfigView(cfg))
	}))
	mux.HandleFunc("/api/identity/peers", get(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		roles, err := peers.roles(ctx)
		if err != nil {
			errorResponse(w, "peer addresses unavailable", http.StatusServiceUnavailable)
			return
		}
		jsonResponse(w, roles)
	}))
	mux.HandleFunc("/api/identity/apps", get(func(w http.ResponseWriter, r *http.Request) {
		apps, damaged := identityForwardAuthApps(d.dataRoot, d.installedUID)
		jsonResponse(w, map[string]interface{}{"apps": apps, "damaged": damaged})
	}))
	mux.HandleFunc("/api/identity/database-pause", get(func(w http.ResponseWriter, r *http.Request) {
		paused, err := d.dbPaused(d.dataRoot)
		if err != nil {
			// The Control Panel's reader treats an unreadable record as no pause; a refused query is what follows.
			logging.Linef("identity-door", "", "database pause unreadable: %v", err)
		}
		jsonResponse(w, map[string]bool{"paused": paused})
	}))
	mux.HandleFunc("/api/identity/app-launch-permissions", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		body, err := appLaunchPermissionsRequest(r.Body)
		if err != nil {
			errorResponse(w, err.Error(), http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		status, answer, err := d.dashboard(ctx, http.MethodPost, "/api/ui-bridge/app-launch-permissions", body)
		if err != nil {
			errorResponse(w, "dashboard unavailable", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write(answer)
	})
	mux.HandleFunc("/api/identity/branding", get(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
		defer cancel()
		branding, err := d.branding(ctx)
		if err != nil {
			// The sign-in page then uses the settings' name and style, as it does when the dashboard is away.
			errorResponse(w, "dashboard branding unavailable", http.StatusServiceUnavailable)
			return
		}
		jsonResponse(w, branding)
	}))
	return mux
}

// identityBranding is what the sign-in page shows of the dashboard's branding.
type identityBranding struct {
	SiteName      string          `json:"site_name"`
	SiteNameStyle json.RawMessage `json:"site_name_style,omitempty"`
}

// appLaunchPermissions is the consent page's question to the dashboard (control-panel
// src/app/application/o/authorize/route.ts): only these fields pass the door.
type appLaunchPermissions struct {
	AppID            string   `json:"appId"`
	IdentityUserID   string   `json:"identityUserId"`
	Username         string   `json:"username"`
	Email            *string  `json:"email"`
	GrantPermissions []string `json:"grantPermissions"`
	DenyUnselected   bool     `json:"denyUnselected"`
}

func appLaunchPermissionsRequest(body io.Reader) ([]byte, error) {
	var request appLaunchPermissions
	decoder := json.NewDecoder(io.LimitReader(body, 64<<10))
	if err := decoder.Decode(&request); err != nil {
		return nil, fmt.Errorf("invalid request")
	}
	if request.AppID == "" || request.IdentityUserID == "" || len(request.GrantPermissions) > 256 {
		return nil, fmt.Errorf("invalid request")
	}
	if request.GrantPermissions == nil {
		request.GrantPermissions = []string{}
	}
	return json.Marshal(request)
}

// dashboardBridgeCall sends one bridge call to the dashboard with the host's bridge token.
func dashboardBridgeCall(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
	ip, err := incus.GetSystemContainerIP("youeye-ui")
	if err != nil {
		return 0, nil, err
	}
	return dashboardBridgeCallTo(ctx, bridgeTokenPath, "http://"+net.JoinHostPort(ip, "3000"), method, path, body)
}

func dashboardBridgeCallTo(ctx context.Context, tokenPath, base, method, path string, body []byte) (int, []byte, error) {
	token, err := readSmallFile(tokenPath, 4096)
	if err != nil {
		return 0, nil, err
	}
	request, err := http.NewRequestWithContext(ctx, method, base+path, strings.NewReader(string(body)))
	if err != nil {
		return 0, nil, err
	}
	request.Header.Set("X-UI-Bridge-Token", strings.TrimSpace(string(token)))
	request.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(request)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	// The consent page's app comes with its pictures inside (data URLs, one for light and one for dark mode).
	answer, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	return response.StatusCode, answer, err
}

// bridgeTokenPath is the host's copy of the dashboard's bridge token (cmd/deploy.go provisionBridgeToken).
var bridgeTokenPath = "/var/lib/youeye/control/.bridge_token"

// dashboardBranding asks the dashboard for its branding as the Control Panel does, and keeps only the name and its
// style: YouEye ID never holds the bridge token, which also lets its holder change the dashboard.
func dashboardBranding(ctx context.Context) (identityBranding, error) {
	ip, err := incus.GetSystemContainerIP("youeye-ui")
	if err != nil {
		return identityBranding{}, err
	}
	return dashboardBrandingFrom(ctx, bridgeTokenPath, "http://"+net.JoinHostPort(ip, "3000"))
}

func dashboardBrandingFrom(ctx context.Context, tokenPath, base string) (identityBranding, error) {
	var out identityBranding
	status, answer, err := dashboardBridgeCallTo(ctx, tokenPath, base, http.MethodGet, "/api/ui-bridge/branding", nil)
	if err != nil {
		return out, err
	}
	if status != http.StatusOK {
		return out, fmt.Errorf("dashboard branding answered %d", status)
	}
	err = json.Unmarshal(answer, &out)
	return out, err
}

func readSmallFile(path string, limit int64) ([]byte, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(io.LimitReader(file, limit))
}

// identityConfigView is youeye.yaml as the control socket returns it, cut down
// to identityConfigKeys (and identityConfigExtraKeys inside `extra`).
func identityConfigView(cfg *YouEyeConfig) map[string]interface{} {
	full := configJSON(cfg)
	out := map[string]interface{}{}
	for key, value := range full {
		if identityConfigKeys[key] {
			out[key] = value
		}
	}
	extra := map[string]string{}
	for key, value := range cfg.Extra {
		if identityConfigExtraKeys[key] {
			extra[key] = value
		}
	}
	if len(extra) > 0 {
		out["extra"] = extra
	}
	return out
}

// identityPeers is the Control Panel's PeerRoles (lib/auth/client-address.ts).
type identityPeers struct {
	Caddy  []string `json:"caddy"`
	Shared []string `json:"shared"`
	// Partial: a network could not be read, so Shared may lack its addresses.
	Partial bool `json:"partial,omitempty"`
}

// errIncusNotFound is a query whose object Incus does not have (a network gone since the list).
var errIncusNotFound = errors.New("not found")

var identityIncus = corepart.NewSocketAPI()

// incusQueryJSON is one GET on the host's Incus socket: the answer's metadata.
func incusQueryJSON(ctx context.Context, path string) ([]byte, error) {
	var raw json.RawMessage
	found, err := identityIncus.Get(ctx, path, &raw)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fmt.Errorf("incus GET %s: %w", path, errIncusNotFound)
	}
	return raw, nil
}

// identityNetworkKeep is how long one network's read is reused, as the Control
// Panel keeps it (lib/incus/kept-networks.ts).
const identityNetworkKeep = 10 * time.Minute

type keptIdentityNetwork struct {
	name    string
	managed bool
	// addresses are the network's own ipv4.address/ipv6.address as read; a
	// bridge's live addresses on the host are added on every ask.
	addresses []string
	at        time.Time
}

// hostInterfaceAddresses is the host's own global addresses on each named
// interface (a managed bridge's: its ipv4.address and ipv6.address as they are
// now). An interface that is not there has none.
func hostInterfaceAddresses(names []string) map[string][]string {
	out := map[string][]string{}
	for _, name := range names {
		iface, err := net.InterfaceByName(name)
		if err != nil {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			prefix, ok := addr.(*net.IPNet)
			if !ok || prefix.IP.IsLoopback() || prefix.IP.IsLinkLocalUnicast() {
				continue
			}
			out[iface.Name] = append(out[iface.Name], prefix.IP.String())
		}
	}
	return out
}

// identityPeerReader reads the peer roles as the Control Panel's
// lib/auth/client-address.ts does, without Incus's whole recursive network
// list: that makes Incus work out every network's users, about a second of its
// CPU on a box with fifty apps. Each ask reads youeye-caddy's live state and
// the list of network names; a network is read on its own the first time it
// is listed, and kept (whether Incus manages it). A managed bridge's live
// addresses on the host's interface are added on every ask, so a bridge made again
// under the same name with another subnet (an app removed and installed again)
// counts at once; the Control Panel's changes to networks never reach Spine.
// One kept longer than identityNetworkKeep answers as kept while it is read
// again behind the answer. An ask waits at most identityNetworksWait for the
// networks not read before (on a busy Incus the first ask after a start reads
// them all): it answers without the rest (partial) and their reads go on into
// what is kept, each network read once at a time.
type identityPeerReader struct {
	query func(context.Context, string) ([]byte, error)
	now   func() time.Time
	// hostAddresses reads the host's addresses on the named interfaces.
	hostAddresses func(names []string) map[string][]string
	// wait is how long an ask waits for networks not read before.
	wait time.Duration

	mu           sync.Mutex
	kept         map[string]keptIdentityNetwork
	reading      map[string]bool
	revalidating bool
}

// identityNetworksWait is how long an ask waits for the networks it has not
// read before, as NETWORKS_WAIT_MS in the Control Panel's client-address.ts.
const identityNetworksWait = 3 * time.Second

// identityNetworkReadTimeout bounds the reads an ask starts, which go on after
// it answers.
const identityNetworkReadTimeout = 15 * time.Second

func newIdentityPeerReader(query func(context.Context, string) ([]byte, error)) *identityPeerReader {
	return &identityPeerReader{
		query: query, now: time.Now, hostAddresses: hostInterfaceAddresses, wait: identityNetworksWait,
		kept: map[string]keptIdentityNetwork{}, reading: map[string]bool{},
	}
}

// readNetwork reads one network: whether Incus manages it, and its own
// ipv4.address/ipv6.address. gone is true when Incus no longer has it.
func (p *identityPeerReader) readNetwork(ctx context.Context, name string) (network keptIdentityNetwork, gone bool, err error) {
	at := p.now()
	raw, err := p.query(ctx, "/1.0/networks/"+url.PathEscape(name))
	if err != nil {
		return network, errors.Is(err, errIncusNotFound), err
	}
	var object struct {
		Managed bool              `json:"managed"`
		Config  map[string]string `json:"config"`
	}
	if err := json.Unmarshal(raw, &object); err != nil {
		return network, false, err
	}
	network = keptIdentityNetwork{name: name, managed: object.Managed, at: at}
	for _, key := range []string{"ipv4.address", "ipv6.address"} {
		value, _, _ := strings.Cut(object.Config[key], "/")
		if ip := net.ParseIP(value); ip != nil {
			network.addresses = append(network.addresses, ip.String())
		}
	}
	return network, false, nil
}

func (p *identityPeerReader) keep(name string, network keptIdentityNetwork) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.kept[name] = network
}

// networks returns every managed network's addresses, from the kept reads and
// the networks not read before.
// partial is true when a listed network is missing from them (unreadable, or
// still being read).
func (p *identityPeerReader) networks(ctx context.Context) (out []keptIdentityNetwork, partial bool, err error) {
	raw, err := p.query(ctx, "/1.0/networks")
	if err != nil {
		return nil, false, err
	}
	var urls []string
	if err := json.Unmarshal(raw, &urls); err != nil {
		return nil, false, err
	}
	listed := map[string]bool{}
	names := []string{}
	for _, entry := range urls {
		rest, ok := strings.CutPrefix(entry, "/1.0/networks/")
		if !ok || rest == "" || strings.ContainsAny(rest, "/?") {
			continue
		}
		name, err := url.PathUnescape(rest)
		if err != nil || name == "" || listed[name] {
			continue
		}
		listed[name] = true
		names = append(names, name)
	}

	now := p.now()
	// start: networks not read before, read now, a few at a time, on their own
	// deadline (so a read the ask stops waiting for is still kept). One being
	// read for an earlier ask is not read twice: this ask goes without it.
	var start, expired []string
	p.mu.Lock()
	for name := range p.kept {
		if !listed[name] {
			delete(p.kept, name)
		}
	}
	for _, name := range names {
		network, ok := p.kept[name]
		switch {
		case !ok && p.reading[name]:
			partial = true
		case !ok:
			p.reading[name] = true
			start = append(start, name)
		case now.Sub(network.at) >= 0 && now.Sub(network.at) < identityNetworkKeep:
			out = append(out, network)
		default:
			out = append(out, network)
			expired = append(expired, name)
		}
	}
	revalidate := len(expired) > 0 && !p.revalidating
	if revalidate {
		p.revalidating = true
	}
	p.mu.Unlock()

	if revalidate {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			defer func() {
				p.mu.Lock()
				p.revalidating = false
				p.mu.Unlock()
			}()
			for _, name := range expired {
				if network, _, err := p.readNetwork(ctx, name); err == nil {
					p.keep(name, network)
				}
			}
		}()
	}
	type read struct {
		name    string
		network keptIdentityNetwork
		gone    bool
		err     error
	}
	results := make(chan read, len(start))
	if len(start) > 0 {
		next := make(chan string, len(start))
		for _, name := range start {
			next <- name
		}
		close(next)
		readCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), identityNetworkReadTimeout)
		var wg sync.WaitGroup
		for range min(4, len(start)) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for name := range next {
					network, gone, err := p.readNetwork(readCtx, name)
					p.mu.Lock()
					delete(p.reading, name)
					if err == nil {
						// Left out and not kept on an error: the next ask reads it again.
						p.kept[name] = network
					}
					p.mu.Unlock()
					results <- read{name: name, network: network, gone: gone, err: err}
				}
			}()
		}
		go func() {
			wg.Wait()
			cancel()
		}()
	}
	timer := time.NewTimer(p.wait)
	defer timer.Stop()
	var failed []string
	pending := len(start)
collect:
	for pending > 0 {
		select {
		case result := <-results:
			pending--
			switch {
			case result.gone:
			case result.err != nil:
				failed = append(failed, result.name)
				partial = true
			default:
				out = append(out, result.network)
			}
		case <-timer.C:
			break collect
		case <-ctx.Done():
			break collect
		}
	}
	if pending > 0 {
		// Still being read: kept when the read ends, so a later ask has it.
		partial = true
	}
	if len(failed) > 0 {
		sort.Strings(failed)
		logging.Linef("identity-door", "", "%d networks unreadable for the peer roles (read again at the next ask): %s", len(failed), strings.Join(failed, ", "))
	}
	return out, partial, nil
}

// roles reads youeye-caddy's live addresses and the host's managed bridge
// addresses, as peerRolesFrom does in the Control Panel.
func (p *identityPeerReader) roles(ctx context.Context) (identityPeers, error) {
	var out identityPeers
	raw, err := p.query(ctx, "/1.0/instances/youeye-caddy/state")
	if err != nil {
		return out, err
	}
	var state struct {
		Network map[string]struct {
			Addresses []struct {
				Address string `json:"address"`
			} `json:"addresses"`
		} `json:"network"`
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		return out, err
	}
	caddy := map[string]bool{}
	for name, nic := range state.Network {
		if name == "lo" {
			continue
		}
		for _, entry := range nic.Addresses {
			if ip := net.ParseIP(entry.Address); ip != nil && !ip.IsLoopback() {
				caddy[ip.String()] = true
			}
		}
	}
	if len(caddy) == 0 {
		return out, fmt.Errorf("youeye-caddy has no address")
	}
	shared := map[string]bool{}
	networks, partial, err := p.networks(ctx)
	if err != nil || partial {
		out.Partial = true
	}
	// A managed network's addresses: its config's (as the Control Panel reads
	// them) and the host's own on its interface now (a bridge made again under
	// its name since it was kept, or one with no address yet).
	var bridges []string
	for _, network := range networks {
		if network.managed {
			bridges = append(bridges, network.name)
		}
	}
	live := p.hostAddresses(bridges)
	for _, network := range networks {
		if !network.managed {
			continue
		}
		for _, address := range append(append([]string{}, network.addresses...), live[network.name]...) {
			if ip := net.ParseIP(address); ip != nil && !caddy[ip.String()] {
				shared[ip.String()] = true
			}
		}
	}
	out.Caddy, out.Shared = sortedKeys(caddy), sortedKeys(shared)
	return out, nil
}

func sortedKeys(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for key := range set {
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

// identityApp is what a sign-in needs of an installed app: where it may return to.
type identityApp struct {
	AppID              string `json:"appId"`
	Subdomain          string `json:"subdomain"`
	Domain             string `json:"domain"`
	ForwardAuthEnabled bool   `json:"forwardAuthEnabled"`
}

// identityForwardAuthApps reads every app's install.json under the data folder,
// with the Control Panel's own checks (lib/market/metadata.ts: a regular file
// of its owner, mode 0600, at most 4 MiB, naming its own app), and keeps the
// apps behind forward-auth. damaged lists the app ids whose record failed them.
func identityForwardAuthApps(dataRoot string, owner int) ([]identityApp, []string) {
	apps, damaged := []identityApp{}, []string{}
	entries, err := os.ReadDir(dataRoot)
	if err != nil {
		return apps, damaged
	}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "app-") || !entry.IsDir() {
			continue
		}
		id := strings.TrimPrefix(entry.Name(), "app-")
		app, err := readIdentityApp(filepath.Join(dataRoot, entry.Name(), "install.json"), id, owner)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			damaged = append(damaged, id)
			continue
		}
		if app.ForwardAuthEnabled {
			apps = append(apps, app)
		}
	}
	return apps, damaged
}

func readIdentityApp(path, id string, owner int) (identityApp, error) {
	var app identityApp
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return app, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return app, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.Mode().IsRegular() || !ok || int(stat.Uid) != owner || info.Mode().Perm() != 0600 || info.Size() == 0 || info.Size() > 4<<20 {
		return app, fmt.Errorf("install record of %s is unsafe", id)
	}
	var record struct {
		identityApp
		Containers []string `json:"containers"`
	}
	if err := json.NewDecoder(file).Decode(&record); err != nil || record.AppID != id || record.Containers == nil {
		return app, fmt.Errorf("install record of %s is invalid", id)
	}
	return record.identityApp, nil
}

// serveIdentityDoor listens on the door socket until the process ends. A door
// that cannot listen is logged and tried again: the control socket must not
// wait for it.
func (s *Server) serveIdentityDoor() {
	for attempt := 0; ; attempt++ {
		err := s.listenIdentityDoor(identityplace.DoorSocket)
		logging.Linef("identity-door", "", "YouEye ID's door to Spine stopped: %v", err)
		time.Sleep(time.Duration(min(attempt+1, 30)) * time.Second)
	}
}

func (s *Server) listenIdentityDoor(path string) error {
	// Its own folder, so the proxy device that carries it into youeye-id reaches nothing else.
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	ownership, err := acquireSocketOwnership(path)
	if err != nil {
		return err
	}
	defer ownership.Close()
	if err := prepareSocketPathOwned(path); err != nil {
		return err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer listener.Close()
	// Root only on the host; the proxy device gives YouEye ID's unit its own copy inside the container.
	if err := os.Chmod(path, 0600); err != nil {
		return err
	}
	server := &http.Server{Handler: s.identityDoorHandler(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second}
	return server.Serve(listener)
}
