package identityhost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
)

// containerDomain is the incusbr0 DNS domain the Control Panel names containers in (CONTAINER_DNS_DOMAIN).
const containerDomain = "youeye"

// Route points every way in to YouEye ID at the container `to`: Caddy's dials,
// the apps' doorways (NAT proxy devices that must sit on the instance they reach),
// the dashboard's proxy and the apps' egress rules. It is safe to run again, and
// it is how a failed move or a rollback goes back (Route(ControlContainer)).
// Every part is tried; the error names each that failed.
func (h Host) Route(ctx context.Context, to string) error {
	if to != identityplace.Container && to != identityplace.ControlContainer {
		return fmt.Errorf("unknown YouEye ID container %q", to)
	}
	from := identityplace.ControlContainer
	if to == identityplace.ControlContainer {
		from = identityplace.Container
	}
	toIP, err := h.IP(to)
	if err != nil {
		return err
	}
	fromIP, err := h.IP(from)
	if err != nil {
		return err
	}
	var failed []string
	if err := h.routeCaddy(ctx, fromIP, toIP); err != nil {
		failed = append(failed, "Caddy: "+err.Error())
	}
	if err := h.routeDoorways(ctx, from, to, toIP); err != nil {
		failed = append(failed, "app doorways: "+err.Error())
	}
	if err := h.routeDashboard(ctx, toIP); err != nil {
		failed = append(failed, "dashboard proxy: "+err.Error())
	}
	if err := h.routeEgress(ctx, fromIP, toIP); err != nil {
		failed = append(failed, "app egress rules: "+err.Error())
	}
	if len(failed) > 0 {
		return fmt.Errorf("route YouEye ID to %s: %s", to, strings.Join(failed, "; "))
	}
	return nil
}

// DialReplacements maps every dial of YouEye ID that is not toIP to toIP: both
// containers' names and fromIP (control-panel src/lib/caddy/client.ts identityDialReplacements).
func DialReplacements(fromIP, toIP string) map[string]string {
	port := fmt.Sprint(identityplace.Port)
	dial := net.JoinHostPort(toIP, port)
	out := map[string]string{}
	for _, name := range []string{identityplace.ControlContainer, identityplace.Container} {
		for _, suffix := range []string{"", "." + containerDomain, ".incus"} {
			out[net.JoinHostPort(name+suffix, port)] = dial
		}
	}
	if fromIP != "" && fromIP != toIP {
		out[net.JoinHostPort(fromIP, port)] = dial
	}
	return out
}

// RewriteDials changes every "dial" in a Caddy config found in replacements.
func RewriteDials(value interface{}, replacements map[string]string) int {
	changed := 0
	switch typed := value.(type) {
	case []interface{}:
		for _, item := range typed {
			changed += RewriteDials(item, replacements)
		}
	case map[string]interface{}:
		if dial, ok := typed["dial"].(string); ok {
			if next, ok := replacements[dial]; ok && next != dial {
				typed["dial"] = next
				changed++
			}
		}
		for key, item := range typed {
			if key != "dial" {
				changed += RewriteDials(item, replacements)
			}
		}
	}
	return changed
}

// CaddyAutosave is Caddy's saved config on the host, which it runs again at
// start (--resume). A stopped Caddy (a System update's recovery) is routed there.
var CaddyAutosave = "/var/lib/youeye/caddy/config/caddy/autosave.json"

// CaddyAdminPort is where Caddy's admin API answers on its static address; tests replace it.
var CaddyAdminPort = "2019"

func (h Host) routeCaddy(ctx context.Context, fromIP, toIP string) error {
	running, exists, err := h.running(ctx, "youeye-caddy")
	if err != nil || !exists {
		return err // no Caddy yet (an install): the Control Panel writes its routes where the record says
	}
	if !running {
		return h.routeCaddyFile(fromIP, toIP)
	}
	caddyIP, err := h.IP("youeye-caddy")
	if err != nil {
		return err
	}
	base := "http://" + net.JoinHostPort(caddyIP, CaddyAdminPort) + "/config/"
	replacements := DialReplacements(fromIP, toIP)
	var last error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 300 * time.Millisecond):
			}
		}
		config, etag, err := h.caddyConfig(ctx, base)
		if err != nil {
			last = err
			continue
		}
		if RewriteDials(config, replacements) == 0 {
			return nil
		}
		body, err := json.Marshal(config)
		if err != nil {
			return err
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, base, bytes.NewReader(body))
		if err != nil {
			return err
		}
		request.Header.Set("Content-Type", "application/json")
		if etag != "" {
			request.Header.Set("If-Match", etag)
		}
		response, err := h.HTTP.Do(request)
		if err != nil {
			last = err
			continue
		}
		text, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		response.Body.Close()
		if response.StatusCode == http.StatusOK {
			return nil
		}
		// 412: the Control Panel wrote between our read and write; read again.
		last = fmt.Errorf("Caddy answered %d: %s", response.StatusCode, strings.TrimSpace(string(text)))
	}
	return last
}

func (h Host) caddyConfig(ctx context.Context, url string) (interface{}, string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, "", err
	}
	response, err := h.HTTP.Do(request)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("Caddy's config answered %d", response.StatusCode)
	}
	var config interface{}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<20)).Decode(&config); err != nil {
		return nil, "", fmt.Errorf("Caddy's config is unreadable: %w", err)
	}
	return config, response.Header.Get("Etag"), nil
}

func (h Host) running(ctx context.Context, instance string) (running, exists bool, err error) {
	raw, err := h.Run(ctx, "incus", "query", "/1.0/instances/"+instance)
	if err != nil {
		if strings.Contains(strings.ToLower(string(raw)+err.Error()), "not found") {
			return false, false, nil
		}
		return false, false, err
	}
	var body struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return false, false, fmt.Errorf("%s is unreadable: %w", instance, err)
	}
	return body.Status == "Running", true, nil
}

// routeCaddyFile rewrites the saved config of a stopped Caddy in place: same
// owner and mode, written whole and renamed over the old one.
func (h Host) routeCaddyFile(fromIP, toIP string) error {
	file := h.Files
	if file == nil {
		file = osFiles{}
	}
	raw, mode, err := file.Read(CaddyAutosave)
	if errors.Is(err, os.ErrNotExist) {
		return nil // no saved config: Caddy starts from its Caddyfile and the Control Panel writes the routes
	}
	if err != nil {
		return err
	}
	var config interface{}
	if err := json.Unmarshal(raw, &config); err != nil {
		return fmt.Errorf("Caddy's saved config is unreadable: %w", err)
	}
	if RewriteDials(config, DialReplacements(fromIP, toIP)) == 0 {
		return nil
	}
	out, err := json.Marshal(config)
	if err != nil {
		return err
	}
	return file.Replace(CaddyAutosave, out, mode)
}

type device map[string]string

func (h Host) devices(ctx context.Context, instance string) (map[string]device, bool, error) {
	raw, err := h.Run(ctx, "incus", "query", "/1.0/instances/"+instance)
	if err != nil {
		if strings.Contains(strings.ToLower(string(raw)+err.Error()), "not found") {
			return nil, false, nil
		}
		return nil, false, err
	}
	var body struct {
		Devices map[string]device `json:"devices"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, false, fmt.Errorf("%s is unreadable: %w", instance, err)
	}
	return body.Devices, true, nil
}

// routeDoorways moves each app's doorway (a NAT proxy on the app's gateway that
// reaches YouEye ID's port) to the instance YouEye ID runs in. NAT proxies must
// sit on the instance they connect to, so a doorway is removed from one and
// added to the other with the same name and listen address.
func (h Host) routeDoorways(ctx context.Context, from, to, toIP string) error {
	source, sourceExists, err := h.devices(ctx, from)
	if err != nil {
		return err
	}
	target, _, err := h.devices(ctx, to)
	if err != nil {
		return err
	}
	connect := "tcp:" + net.JoinHostPort(toIP, fmt.Sprint(identityplace.Port))
	var failed []string
	names := make([]string, 0, len(source))
	for name := range source {
		names = append(names, name)
	}
	sort.Strings(names)
	if sourceExists {
		for _, name := range names {
			dev := source[name]
			if !isDoorway(name, dev) {
				continue
			}
			if _, err := h.Run(ctx, "incus", "config", "device", "remove", from, name); err != nil {
				failed = append(failed, err.Error())
				continue
			}
			if _, exists := target[name]; exists {
				if _, err := h.Run(ctx, "incus", "config", "device", "remove", to, name); err != nil {
					failed = append(failed, err.Error())
				}
			}
			if _, err := h.Run(ctx, "incus", "config", "device", "add", to, name, "proxy",
				"bind=host", "nat=true", "listen="+dev["listen"], "connect="+connect); err != nil {
				failed = append(failed, err.Error())
				// Put it back where it was rather than leave the app with none.
				_, _ = h.Run(ctx, "incus", "config", "device", "add", from, name, "proxy",
					"bind=host", "nat=true", "listen="+dev["listen"], "connect="+dev["connect"])
			}
		}
	}
	// Doorways already on the target that reach an old address.
	for name, dev := range target {
		if isDoorway(name, dev) && dev["connect"] != connect {
			if _, err := h.Run(ctx, "incus", "config", "device", "set", to, name, "connect="+connect); err != nil {
				failed = append(failed, err.Error())
			}
		}
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}

func isDoorway(name string, dev device) bool {
	return strings.HasPrefix(name, "app-") && strings.HasSuffix(name, doorwaySuffix) && dev["type"] == "proxy" && dev["nat"] == "true"
}

// routeDashboard points the dashboard's proxy at YouEye ID's address.
func (h Host) routeDashboard(ctx context.Context, toIP string) error {
	devices, exists, err := h.devices(ctx, "youeye-ui")
	if err != nil || !exists {
		return err
	}
	dev, ok := devices[uiProxyDevice]
	connect := "tcp:" + net.JoinHostPort(toIP, fmt.Sprint(identityplace.Port))
	if !ok || dev["connect"] == connect {
		return nil
	}
	_, err = h.Run(ctx, "incus", "config", "device", "set", "youeye-ui", uiProxyDevice, "connect="+connect)
	return err
}

type networkACL struct {
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Ingress     []map[string]any  `json:"ingress"`
	Egress      []map[string]any  `json:"egress"`
	Config      map[string]string `json:"config"`
}

// routeEgress points the apps' egress rule for YouEye ID at its address.
func (h Host) routeEgress(ctx context.Context, fromIP, toIP string) error {
	raw, err := h.Run(ctx, "incus", "query", "/1.0/network-acls?recursion=1")
	if err != nil {
		return err
	}
	var acls []networkACL
	if err := json.Unmarshal(raw, &acls); err != nil {
		return fmt.Errorf("network rules are unreadable: %w", err)
	}
	port := fmt.Sprint(identityplace.Port)
	var failed []string
	for _, acl := range acls {
		if !strings.HasPrefix(acl.Name, "ye-app-") || !strings.HasSuffix(acl.Name, "-egress") {
			continue
		}
		changed := false
		for _, rule := range acl.Egress {
			if rule["destination"] == fromIP+"/32" && fmt.Sprint(rule["destination_port"]) == port && fmt.Sprint(rule["protocol"]) == "tcp" {
				rule["destination"] = toIP + "/32"
				changed = true
			}
		}
		if !changed {
			continue
		}
		if acl.Ingress == nil {
			acl.Ingress = []map[string]any{}
		}
		if acl.Config == nil {
			acl.Config = map[string]string{}
		}
		body, err := json.Marshal(map[string]any{"description": acl.Description, "ingress": acl.Ingress, "egress": acl.Egress, "config": acl.Config})
		if err != nil {
			return err
		}
		if _, err := h.Run(ctx, "incus", "query", "-X", "PUT", "/1.0/network-acls/"+acl.Name, "--data", string(body)); err != nil {
			failed = append(failed, err.Error())
		}
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}
