// Package identityhost does on the host what YouEye ID's own container needs:
// the container (youeye-id, from the Control Panel's image), its folder, its
// network rules, and every route that reaches YouEye ID (Caddy's dials, the
// apps' doorways, the dashboard's proxy and the apps' egress rules).
//
// youeye-id holds no state: YouEye ID's data is in its own database (youeye_id).
// It gets no Incus certificate, no data folder and not Spine's control socket:
// only its folder (corepart.IdentityEtc) and Spine's narrow door
// (identityplace.DoorSocket).
package identityhost

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	neturl "net/url"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
)

const (
	// ACLName is youeye-id's network ACL.
	ACLName = "ye-identity"
	// DoorDevice is the proxy device that carries Spine's narrow door into youeye-id.
	DoorDevice = "spine-door"
	// doorwaySuffix ends the name of every app's doorway to YouEye ID (control-panel src/lib/incus/app-network.ts).
	doorwaySuffix = "-identity-proxy"
	// uiProxyDevice is the dashboard's proxy to YouEye ID (spine/internal/api/server.go ensureUIIdentityProxy).
	uiProxyDevice = "identity-proxy"
	// DatabaseURLFile is YouEye ID's runtime login on its own database, in youeye-id
	// (control-panel src/lib/identity/database.ts reads it). The only login it holds.
	DatabaseURLFile = "/etc/youeye-id/database.url"
	// ServiceTokenFile is the token of YouEye ID's internal API, in youeye-id.
	ServiceTokenFile = "/etc/youeye-id/service-token"
	// ControlAddressFile is youeye-control's address in youeye-id: the internal
	// API answers only the Control Panel (control-panel src/lib/identity/internal-api.ts).
	ControlAddressFile = "/etc/youeye-id/control-address"
	// postgresContainer is the platform's PostgreSQL, where youeye_id lives.
	postgresContainer = "youeye-postgres"
)

// Host runs the commands; tests replace Run, Pipe, IP and HTTP.
type Host struct {
	// Run runs one command and returns its combined output.
	Run func(ctx context.Context, name string, args ...string) ([]byte, error)
	// Input runs one command with stdin (secrets never go in argv).
	Input func(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error)
	// Pipe runs from | to.
	Pipe func(ctx context.Context, from, to []string) error
	// IP is a system container's static incusbr0 address.
	IP func(name string) (string, error)
	// HTTP reaches Caddy's admin API and YouEye ID's keys.
	HTTP *http.Client
	// Files reads and replaces Caddy's saved config; nil is the host's own.
	Files Files
	// Parts makes youeye-id; the zero value is the host's.
	Parts corepart.Parts
}

// Native is the host's own.
func Native() Host {
	return Host{Run: runCommand, Input: inputCommand, Pipe: pipeCommands, IP: incus.GetSystemContainerIP, HTTP: &http.Client{Timeout: 15 * time.Second}}
}

func runCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return out, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(limit(out, 2048))))
	}
	return out, nil
}

func inputCommand(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = bytes.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return out, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(limit(out, 2048))))
	}
	return out, nil
}

func pipeCommands(ctx context.Context, from, to []string) error {
	source := exec.CommandContext(ctx, from[0], from[1:]...)
	sink := exec.CommandContext(ctx, to[0], to[1:]...)
	reader, writer := io.Pipe()
	source.Stdout = writer
	sink.Stdin = reader
	var sourceErr, sinkErr bytes.Buffer
	source.Stderr, sink.Stderr = &sourceErr, &sinkErr
	if err := sink.Start(); err != nil {
		return err
	}
	if err := source.Start(); err != nil {
		writer.Close()
		_ = sink.Wait()
		return err
	}
	errSource := source.Wait()
	writer.CloseWithError(errSource)
	errSink := sink.Wait()
	if errSource != nil || errSink != nil {
		return fmt.Errorf("copy between containers: %v %s / %v %s", errSource, strings.TrimSpace(string(limit(sourceErr.Bytes(), 1024))),
			errSink, strings.TrimSpace(string(limit(sinkErr.Bytes(), 1024))))
	}
	return nil
}

func limit(b []byte, n int) []byte {
	if len(b) > n {
		return b[:n]
	}
	return b
}

// aclRules are youeye-id's network rules: in, only YouEye ID's port (Caddy, the
// apps' doorways and the dashboard's proxy reach it there; replies follow); out,
// only the platform database and the dashboard's public pages (its icon). DNS and
// DHCP to the bridge stay open by Incus.
func (h Host) aclRules() (map[string]interface{}, error) {
	postgres, err := h.IP("youeye-postgres")
	if err != nil {
		return nil, err
	}
	ui, err := h.IP("youeye-ui")
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"description": "YouEye ID: in only to its port, out only to the platform database and the dashboard",
		"ingress": []map[string]string{
			{"action": "allow", "state": "enabled", "protocol": "tcp", "destination_port": fmt.Sprint(identityplace.Port), "description": "YouEye ID"},
		},
		"egress": []map[string]string{
			{"action": "allow", "state": "enabled", "protocol": "tcp", "destination": postgres + "/32", "destination_port": "5432", "description": "platform database"},
			{"action": "allow", "state": "enabled", "protocol": "tcp", "destination": ui + "/32", "destination_port": "3000", "description": "dashboard's public icon"},
		},
		"config": map[string]string{},
	}, nil
}

func (h Host) ensureACL(ctx context.Context) error {
	want, err := h.aclRules()
	if err != nil {
		return err
	}
	body, err := json.Marshal(want)
	if err != nil {
		return err
	}
	if _, err := h.Run(ctx, "incus", "query", "/1.0/network-acls/"+ACLName); err != nil {
		create := map[string]interface{}{"name": ACLName}
		for key, value := range want {
			create[key] = value
		}
		raw, _ := json.Marshal(create)
		_, err = h.Run(ctx, "incus", "query", "-X", "POST", "/1.0/network-acls", "--data", string(raw))
		return err
	}
	_, err = h.Run(ctx, "incus", "query", "-X", "PUT", "/1.0/network-acls/"+ACLName, "--data", string(body))
	return err
}

// DatabaseURL is YouEye ID's runtime login: youeye_id_app on youeye_id at the
// platform PostgreSQL's address.
func (h Host) DatabaseURL() (string, error) {
	files := h.Files
	if files == nil {
		files = osFiles{}
	}
	raw, _, err := files.Read(identityplace.AppPasswordPath(identityplace.DataRoot))
	if err != nil {
		return "", fmt.Errorf("YouEye ID's database login is not set up yet: %w", err)
	}
	password := strings.TrimSpace(string(raw))
	if password == "" || len(password) > 512 {
		return "", fmt.Errorf("YouEye ID's database login is not readable")
	}
	ip, err := h.IP(postgresContainer)
	if err != nil {
		return "", err
	}
	u := neturl.URL{Scheme: "postgresql", User: neturl.UserPassword("youeye_id_app", password),
		Host: net.JoinHostPort(ip, "5432"), Path: "/youeye_id"}
	return u.String(), nil
}

// Ready waits until YouEye ID in youeye-id serves its signing keys.
func (h Host) Ready(ctx context.Context) error {
	ip, err := h.IP(identityplace.Container)
	if err != nil {
		return err
	}
	var last error
	for {
		keys, err := h.keys(ctx, ip)
		if err == nil && len(keys) == 0 {
			err = errors.New("YouEye ID in youeye-id serves no signing key")
		}
		if err == nil {
			return nil
		}
		last = err
		select {
		case <-ctx.Done():
			return fmt.Errorf("YouEye ID in youeye-id did not become ready: %w", last)
		case <-time.After(time.Second):
		}
	}
}

func (h Host) keys(ctx context.Context, ip string) ([]string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+net.JoinHostPort(ip, fmt.Sprint(identityplace.Port))+"/oauth/jwks", nil)
	if err != nil {
		return nil, err
	}
	response, err := h.HTTP.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("signing keys answered %d", response.StatusCode)
	}
	var document struct {
		Keys []struct {
			N string `json:"n"`
			E string `json:"e"`
		} `json:"keys"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&document); err != nil {
		return nil, err
	}
	out := []string{}
	for _, key := range document.Keys {
		out = append(out, key.N+"."+key.E)
	}
	sort.Strings(out)
	return out, nil
}

// WriteFolder writes youeye-id's own folder on the host (mounted read-only at /etc/youeye-id): its env file, its
// runtime login, the internal API's token and the Control Panel's address. Its session secret stays once made.
// changed says whether a running YouEye ID must restart to read it. The login exists once the Control Panel set up
// YouEye ID's database (a fresh install's infrastructure step): before that it fails.
func (h Host) WriteFolder() (bool, error) {
	folder := corepart.IdentityEtc()
	url, err := h.DatabaseURL()
	if err != nil {
		return false, err
	}
	token, err := identityplace.ServiceToken(identityplace.DataRoot)
	if err != nil {
		return false, err
	}
	control, err := h.IP(identityplace.ControlContainer)
	if err != nil {
		return false, err
	}
	envPath := filepath.Join(folder, filepath.Base(corepart.IdentityEnv))
	env, err := corepart.ReadEnv(envPath)
	if err != nil {
		return false, err
	}
	secret, _ := env.Get("JWT_SECRET")
	if !validSecret(secret) {
		buf := make([]byte, 32)
		if _, err := rand.Read(buf); err != nil {
			return false, err
		}
		secret = hex.EncodeToString(buf)
	}
	env = corepart.Env{
		{"NODE_ENV", "production"},
		{"PORT", fmt.Sprint(identityplace.Port)},
		{"HOSTNAME", "0.0.0.0"},
		{"IDENTITY_SERVICE", "true"},
		{"IDENTITY_STANDALONE", "true"},
		{"SPINE_SOCKET", identityplace.DoorSocketInContainer},
		{"SECURE_COOKIES", "true"},
		{"JWT_SECRET", secret},
	}
	changed, err := corepart.WriteEnv(envPath, env)
	if err != nil {
		return false, err
	}
	for name, value := range map[string]string{DatabaseURLFile: url, ServiceTokenFile: token, ControlAddressFile: control} {
		c, err := corepart.WriteFile(filepath.Join(folder, filepath.Base(name)), []byte(value+"\n"))
		if err != nil {
			return false, fmt.Errorf("write youeye-id's %s: %w", filepath.Base(name), err)
		}
		changed = changed || c
	}
	return changed, nil
}

func validSecret(secret string) bool {
	if len(secret) < 32 || len(secret) > 256 {
		return false
	}
	for _, r := range secret {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("+/=_-.", r)) {
			return false
		}
	}
	return true
}

// Spec is youeye-id from image, after its network rules exist.
func (h Host) Spec(ctx context.Context, image corepart.Image) (corepart.Spec, error) {
	if err := h.ensureACL(ctx); err != nil {
		return corepart.Spec{}, err
	}
	ip, err := h.IP(identityplace.Container)
	if err != nil {
		return corepart.Spec{}, err
	}
	return corepart.IdentitySpec(image, ip, identityplace.DoorSocket, ACLName), nil
}

// Install makes youeye-id from the Control Panel's image (or starts the one there, or replaces one of another
// image), waits for its signing keys and points every route at it (routes a restored backup brought from a box
// where YouEye ID ran beside the Control Panel included).
func (h Host) Install(ctx context.Context, image corepart.Image) error {
	changed, err := h.WriteFolder()
	if err != nil {
		return err
	}
	spec, err := h.Spec(ctx, image)
	if err != nil {
		return err
	}
	if err := corepart.EnsureFolders(spec); err != nil {
		return err
	}
	parts := h.parts()
	// A tried image (youeye core try) goes first: a pending try gives the release's container back.
	if _, _, err := parts.UndoTry(ctx, identityplace.Container); err != nil {
		return err
	}
	replaced := false
	instance, found, err := parts.Inspect(ctx, identityplace.Container)
	switch {
	case err != nil:
		return err
	case !found:
		err = parts.Create(ctx, spec)
	case instance.Config[corepart.KeyImage] == image.Digest && changed:
		err = parts.Restart(ctx, identityplace.Container)
	case instance.Config[corepart.KeyImage] == image.Digest:
		err = parts.Start(ctx, identityplace.Container)
	default:
		replaced = true
		err = parts.Replace(ctx, spec)
	}
	if err != nil {
		return err
	}
	ready, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if err := h.Ready(ready); err != nil {
		if replaced {
			_ = parts.Restore(ctx, identityplace.Container, true)
		}
		return err
	}
	if replaced {
		if err := parts.Commit(ctx, identityplace.Container); err != nil {
			return err
		}
	}
	return h.Route(ctx, identityplace.Container)
}

func (h Host) parts() corepart.Parts {
	if h.Parts.API != nil {
		return h.Parts
	}
	return corepart.Native()
}
