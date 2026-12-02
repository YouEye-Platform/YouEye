package appexec

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"golang.org/x/sys/unix"
)

// Port is the stand-in's port on an app's gateway; `${exec.docker_host}` is `tcp://<gateway>:2375`.
const Port = 2375

// DefaultStatePath keeps the registrations so Spine serves them again after a restart, before the Control Panel's
// next reconcile pass re-registers them.
const DefaultStatePath = "/var/lib/youeye/state/app-exec.json"

const stateSchema = "youeye.app-exec.v1"

// maxSidecars caps one registration.
const maxSidecars = 16

var (
	appIDPattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	instancePattern    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$`)
	networkPattern     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$`)
	sidecarNamePattern = regexp.MustCompile(`^[a-z0-9-]{1,30}$`)
)

// Registration is one app's stand-in, as the Control Panel registers it from the app's record (install.json).
type Registration struct {
	AppID          string `json:"appId"`
	InstallationID string `json:"installationId,omitempty"`
	// Network is the app's Incus bridge; the stand-in listens on its gateway address.
	Network string `json:"network"`
	// Main is the Incus instance allowed to call the stand-in.
	Main string `json:"main"`
	// Sidecars maps the names the app uses in the Docker API (the manifest's `exec:` names) to Incus instances.
	Sidecars map[string]string `json:"sidecars"`
}

// Status is a registration and whether Spine serves it.
type Status struct {
	Registration
	Gateway   string `json:"gateway"`
	Address   string `json:"address"`
	Listening bool   `json:"listening"`
	Error     string `json:"error,omitempty"`
}

// ValidationError is a registration Spine refuses (the caller sent something wrong).
type ValidationError struct{ message string }

func (e *ValidationError) Error() string { return e.message }

func invalid(format string, args ...any) error {
	return &ValidationError{message: fmt.Sprintf(format, args...)}
}

// Manager holds the registered apps and their listeners.
type Manager struct {
	runtime   Runtime
	statePath string
	// listen binds an app's listener (tests replace it).
	listen func(gateway string) (net.Listener, error)

	mu   sync.Mutex
	apps map[string]*appServer
	// touched holds the apps a Put or a Delete changed while Restore runs (nil otherwise): Restore leaves those as the
	// caller set them.
	touched map[string]bool
}

// NewManager returns a Manager whose registrations are kept at statePath ("" keeps none).
func NewManager(runtime Runtime, statePath string) *Manager {
	return &Manager{runtime: runtime, statePath: statePath, listen: listenFreebind, apps: map[string]*appServer{}}
}

// listenFreebind binds gateway:2375 even before the app's bridge has its address (Spine starts before Incus brings
// the bridges up), so a restart never leaves a registered app without its stand-in.
func listenFreebind(gateway string) (net.Listener, error) {
	config := net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var setErr error
		if err := raw.Control(func(fd uintptr) {
			setErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_FREEBIND, 1)
		}); err != nil {
			return err
		}
		return setErr
	}}
	return config.Listen(context.Background(), "tcp4", net.JoinHostPort(gateway, strconv.Itoa(Port)))
}

func validate(reg Registration) error {
	if !appIDPattern.MatchString(reg.AppID) {
		return invalid("invalid app id %q", reg.AppID)
	}
	if reg.InstallationID != "" && !instancePattern.MatchString(reg.InstallationID) {
		return invalid("invalid installation id")
	}
	if !networkPattern.MatchString(reg.Network) {
		return invalid("invalid network %q", reg.Network)
	}
	if !instancePattern.MatchString(reg.Main) {
		return invalid("invalid main instance %q", reg.Main)
	}
	if len(reg.Sidecars) == 0 {
		return invalid("no sidecars to run commands in")
	}
	if len(reg.Sidecars) > maxSidecars {
		return invalid("more than %d sidecars", maxSidecars)
	}
	seen := map[string]bool{reg.Main: true}
	for name, instance := range reg.Sidecars {
		if name == "main" || !sidecarNamePattern.MatchString(name) {
			return invalid("invalid sidecar name %q", name)
		}
		if !instancePattern.MatchString(instance) {
			return invalid("invalid sidecar instance %q", instance)
		}
		if seen[instance] {
			return invalid("instance %s is listed twice (or is main)", instance)
		}
		seen[instance] = true
	}
	return nil
}

// ownedBy reports why config (an instance's or a network's) is not this app's, or "" when it is.
func ownedBy(config map[string]string, reg Registration) string {
	if config[AppTag] != reg.AppID {
		return fmt.Sprintf("%s is %q, not %q", AppTag, config[AppTag], reg.AppID)
	}
	if reg.InstallationID != "" && config[InstallationTag] != "" && config[InstallationTag] != reg.InstallationID {
		return fmt.Sprintf("%s is %q, not %q", InstallationTag, config[InstallationTag], reg.InstallationID)
	}
	return ""
}

// gatewayOf reads the gateway address of the app's bridge, checking that the bridge is the app's.
func (m *Manager) gatewayOf(ctx context.Context, reg Registration) (string, error) {
	network, err := m.runtime.Network(ctx, reg.Network)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return "", invalid("network %s does not exist", reg.Network)
		}
		return "", err
	}
	if why := ownedBy(network.Config, reg); why != "" {
		return "", invalid("network %s is not this app's: %s", reg.Network, why)
	}
	address, _, _ := strings.Cut(network.Config["ipv4.address"], "/")
	ip := net.ParseIP(address).To4()
	if ip == nil {
		return "", invalid("network %s has no IPv4 gateway", reg.Network)
	}
	return ip.String(), nil
}

// Put registers (or updates) an app's stand-in. Spine checks that the network and every instance carry the app's
// tags, so a registration can never point the stand-in at another app's containers.
func (m *Manager) Put(ctx context.Context, reg Registration) (Status, error) {
	if err := validate(reg); err != nil {
		return Status{}, err
	}
	gateway, err := m.gatewayOf(ctx, reg)
	if err != nil {
		return Status{}, err
	}
	instances := []string{reg.Main}
	for _, instance := range reg.Sidecars {
		instances = append(instances, instance)
	}
	for _, name := range instances {
		instance, err := m.runtime.Instance(ctx, name)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				return Status{}, invalid("instance %s does not exist", name)
			}
			return Status{}, err
		}
		if why := ownedBy(instance.Config, reg); why != "" {
			return Status{}, invalid("instance %s is not this app's: %s", name, why)
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	m.touch(reg.AppID)
	current := m.apps[reg.AppID]
	if current != nil && current.gateway == gateway && current.listening() {
		current.setRegistration(reg)
	} else {
		if current != nil {
			current.close()
		}
		current = newAppServer(m.runtime, reg, gateway)
		current.start(m.listen)
		m.apps[reg.AppID] = current
	}
	if err := m.saveLocked(); err != nil {
		logging.Linef("app-exec", reg.AppID, "could not save registrations: %v", err)
	}
	status := current.status()
	if !status.Listening {
		return status, fmt.Errorf("listen on %s: %s", status.Address, status.Error)
	}
	return status, nil
}

// Get returns an app's registration.
func (m *Manager) Get(appID string) (Status, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	app := m.apps[appID]
	if app == nil {
		return Status{}, false
	}
	return app.status(), true
}

// List returns every registration, by app id.
func (m *Manager) List() []Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	statuses := make([]Status, 0, len(m.apps))
	for _, app := range m.apps {
		statuses = append(statuses, app.status())
	}
	sort.Slice(statuses, func(i, j int) bool { return statuses[i].AppID < statuses[j].AppID })
	return statuses
}

// Delete stops an app's stand-in: the listener closes and its running commands are stopped.
func (m *Manager) Delete(appID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.touch(appID)
	app := m.apps[appID]
	if app == nil {
		return false
	}
	app.close()
	delete(m.apps, appID)
	if err := m.saveLocked(); err != nil {
		logging.Linef("app-exec", appID, "could not save registrations: %v", err)
	}
	return true
}

// Close stops every stand-in (tests; Spine exits without it).
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, app := range m.apps {
		app.close()
	}
	m.apps = map[string]*appServer{}
}

type stateFile struct {
	Schema string         `json:"schema"`
	Apps   []savedAppExec `json:"apps"`
}

type savedAppExec struct {
	Registration
	Gateway string `json:"gateway"`
}

func (m *Manager) saveLocked() error {
	if m.statePath == "" {
		return nil
	}
	state := stateFile{Schema: stateSchema, Apps: []savedAppExec{}}
	for _, app := range m.apps {
		state.Apps = append(state.Apps, savedAppExec{Registration: app.registration(), Gateway: app.gateway})
	}
	sort.Slice(state.Apps, func(i, j int) bool { return state.Apps[i].AppID < state.Apps[j].AppID })
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	return writeAtomic(m.statePath, append(data, '\n'))
}

// Restore serves the saved registrations again (at Spine start). A registration whose network is gone, or no longer
// the app's, is dropped; when Incus cannot answer yet, the saved gateway is used and the Control Panel's next
// reconcile pass corrects it.
func (m *Manager) Restore(ctx context.Context) error {
	if m.statePath == "" {
		return nil
	}
	data, err := os.ReadFile(m.statePath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var state stateFile
	if err := json.Unmarshal(data, &state); err != nil {
		return fmt.Errorf("read %s: %w", m.statePath, err)
	}
	if state.Schema != stateSchema {
		return fmt.Errorf("read %s: unknown schema %q", m.statePath, state.Schema)
	}
	// Incus is asked without the lock (it can be slow while the box starts): List, Put and Delete keep answering, and
	// an app one of them changes meanwhile is left as they set it.
	m.mu.Lock()
	m.touched = map[string]bool{}
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.touched = nil
		m.mu.Unlock()
	}()
	type restored struct {
		reg     Registration
		gateway string
	}
	var ready []restored
	changed := false
	for _, saved := range state.Apps {
		reg := saved.Registration
		if validate(reg) != nil {
			changed = true
			continue
		}
		gateway, err := m.gatewayOf(ctx, reg)
		var refused *ValidationError
		if errors.As(err, &refused) {
			logging.Linef("app-exec", reg.AppID, "dropping saved registration: %v", err)
			changed = true
			continue
		}
		if err != nil {
			gateway = saved.Gateway
			if net.ParseIP(gateway).To4() == nil {
				changed = true
				continue
			}
		}
		if gateway != saved.Gateway {
			changed = true
		}
		ready = append(ready, restored{reg: reg, gateway: gateway})
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	for _, app := range ready {
		if m.apps[app.reg.AppID] != nil || m.touched[app.reg.AppID] {
			changed = true
			continue
		}
		server := newAppServer(m.runtime, app.reg, app.gateway)
		server.start(m.listen)
		m.apps[app.reg.AppID] = server
	}
	if changed {
		return m.saveLocked()
	}
	return nil
}

// touch records that a caller changed appID while Restore runs (m.mu held).
func (m *Manager) touch(appID string) {
	if m.touched != nil {
		m.touched[appID] = true
	}
}

func writeAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".app-exec-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// shutdownTimeout bounds how long closing a stand-in waits for its HTTP server.
const shutdownTimeout = 2 * time.Second
