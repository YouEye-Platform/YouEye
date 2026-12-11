package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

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
	health       http.HandlerFunc
	loadConfig   func() (*YouEyeConfig, error)
	incusQuery   func(ctx context.Context, path string) ([]byte, error)
	dataRoot     string
	dbPaused     func(dataRoot string) (bool, error)
	installedUID int
	branding     func(ctx context.Context) (identityBranding, error)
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
		roles, err := identityPeerRoles(ctx, d.incusQuery)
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
	answer, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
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
}

func incusQueryJSON(ctx context.Context, path string) ([]byte, error) {
	return exec.CommandContext(ctx, "incus", "query", path).Output()
}

// identityPeerRoles reads youeye-caddy's live addresses and the host's managed
// bridge addresses, as peerRolesFrom does in the Control Panel.
func identityPeerRoles(ctx context.Context, query func(context.Context, string) ([]byte, error)) (identityPeers, error) {
	var out identityPeers
	raw, err := query(ctx, "/1.0/instances/youeye-caddy/state")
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
	if raw, err := query(ctx, "/1.0/networks?recursion=1"); err == nil {
		var networks []struct {
			Managed bool              `json:"managed"`
			Config  map[string]string `json:"config"`
		}
		if json.Unmarshal(raw, &networks) == nil {
			for _, network := range networks {
				if !network.Managed {
					continue
				}
				for _, key := range []string{"ipv4.address", "ipv6.address"} {
					value, _, _ := strings.Cut(network.Config[key], "/")
					if ip := net.ParseIP(value); ip != nil && !caddy[ip.String()] {
						shared[ip.String()] = true
					}
				}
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
