// Package corepart makes and replaces YouEye's own core containers (the Control Panel, YouEye ID, the dashboard)
// from OCI images Spine loaded from release files.
//
// A core container holds no state of its own: what it needs comes from host folders mounted read-only (its env
// file, tokens, certificates, the selected release) or from the data disk, so a new container from a new image is
// the whole update of a part. Replace keeps the old container, stopped and renamed <name>-previous, until Commit
// removes it; Restore brings it back (its name, its address, its devices) and removes the new one.
package corepart

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
)

const (
	// PreviousSuffix names the old container a replacement keeps until it is committed.
	PreviousSuffix = "-previous"
	// KeyImage records the OCI manifest digest a core container was made from.
	KeyImage = "user.youeye.core.image"
	// keyNIC keeps a -previous container's eth0 (JSON) while the new one holds its address: the held container's eth0
	// is masked (type none), so Incus refuses no address on two NICs, even of a stopped container, and releases the
	// old NIC's DHCP lease. Kept, that lease names the static address for the old MAC, and dnsmasq gives the new
	// container (a new MAC) a dynamic address instead of its own.
	keyNIC = "user.youeye.core.eth0"
	// keyIPv4 is where a -previous container held only its static address before keyNIC; Restore still gives it back.
	keyIPv4 = "user.youeye.core.ipv4"
	// keyAutostart keeps a -previous container's boot.autostart while it is held off.
	keyAutostart = "user.youeye.core.autostart"
	// KeyIdentity is the identity a replacement carries over from the container it replaces (see Identity).
	KeyIdentity = "user.youeye.core.identity"
	// KeyRequest is the System update that holds a container (the checkpoint's label); a replacement carries it.
	KeyRequest = "user.youeye.core-request"
	// Network is the bridge core containers live on.
	Network = "incusbr0"
)

// Spec is one core container.
type Spec struct {
	Name string
	// Fingerprint is the Incus image; Digest its OCI manifest digest (recorded in KeyImage).
	Fingerprint string
	Digest      string
	// IP is the static incusbr0 address.
	IP string
	// Command is the start command (oci.entrypoint; Incus splits it on spaces).
	Command string
	// Config is the instance configuration beyond the image's own (environment.*, boot.*, limits.*, user.*).
	Config map[string]string
	// NIC holds eth0's keys beyond its network and address (security.acls…).
	NIC map[string]string
	// Devices are every device but eth0.
	Devices map[string]map[string]string
}

// Instance is what Inspect reads.
type Instance struct {
	Name     string                       `json:"name"`
	Status   string                       `json:"status"`
	Config   map[string]string            `json:"config"`
	Devices  map[string]map[string]string `json:"devices"`
	Profiles []string                     `json:"profiles"`
	// Writable fields carried by a PUT.
	Architecture string `json:"architecture"`
	Ephemeral    bool   `json:"ephemeral"`
	Stateful     bool   `json:"stateful"`
	Description  string `json:"description"`
}

// Running is true while the container runs.
func (i Instance) Running() bool { return strings.EqualFold(i.Status, "Running") }

// Parts makes and replaces core containers.
type Parts struct {
	API API
	// ZFS, when set, lets a create repair its image's half-made volume first (RepairImageVolume).
	ZFS ZFS
	// StopTimeout is how long a clean stop may take before it is forced.
	StopTimeout time.Duration
}

// Native is the host's.
func Native() Parts { return Parts{API: NewSocketAPI(), ZFS: HostZFS{}, StopTimeout: 30 * time.Second} }

func instancePath(name string) string { return "/1.0/instances/" + name }

// Inspect reads a container; found is false when there is none.
func (p Parts) Inspect(ctx context.Context, name string) (Instance, bool, error) {
	var instance Instance
	found, err := p.API.Get(ctx, instancePath(name), &instance)
	if err != nil || !found {
		return Instance{}, found, err
	}
	if instance.Config == nil {
		instance.Config = map[string]string{}
	}
	if instance.Devices == nil {
		instance.Devices = map[string]map[string]string{}
	}
	return instance, true, nil
}

func (s Spec) validate() error {
	switch {
	case s.Name == "" || strings.HasSuffix(s.Name, PreviousSuffix):
		return fmt.Errorf("core container name %q is not allowed", s.Name)
	case s.Fingerprint == "":
		return fmt.Errorf("%s: no image", s.Name)
	case s.IP == "":
		return fmt.Errorf("%s: no address", s.Name)
	case s.Command == "":
		return fmt.Errorf("%s: no start command", s.Name)
	}
	if _, ok := s.Devices["eth0"]; ok {
		return fmt.Errorf("%s: eth0 is made from the address and NIC keys", s.Name)
	}
	return nil
}

func (s Spec) nic() map[string]string {
	nic := map[string]string{"type": "nic", "network": Network, "name": "eth0", "ipv4.address": s.IP, "ipv6.address": "none"}
	for key, value := range s.NIC {
		nic[key] = value
	}
	return nic
}

func (s Spec) body() map[string]any {
	config := map[string]string{
		"boot.autostart":      "true",
		"boot.autorestart":    "true",
		"security.privileged": "false",
		"security.nesting":    "false",
		"oci.entrypoint":      s.Command,
		KeyImage:              s.Digest,
	}
	for key, value := range s.Config {
		config[key] = value
	}
	devices := map[string]map[string]string{"eth0": s.nic()}
	for name, device := range s.Devices {
		devices[name] = device
	}
	return map[string]any{
		"name":     s.Name,
		"type":     "container",
		"source":   map[string]string{"type": "image", "fingerprint": s.Fingerprint},
		"config":   config,
		"devices":  devices,
		"profiles": []string{"default"},
	}
}

// Create makes the container and starts it. It refuses when one of that name exists.
func (p Parts) Create(ctx context.Context, spec Spec) error {
	if err := p.CreateStopped(ctx, spec); err != nil {
		return err
	}
	return p.Start(ctx, spec.Name)
}

// CreateStopped makes the container and leaves it stopped.
func (p Parts) CreateStopped(ctx context.Context, spec Spec) error {
	if err := spec.validate(); err != nil {
		return err
	}
	if _, found, err := p.Inspect(ctx, spec.Name); err != nil {
		return err
	} else if found {
		return fmt.Errorf("%s already exists", spec.Name)
	}
	if err := p.createInstance(ctx, spec); err != nil {
		return err
	}
	return nil
}

// Start starts a container that is not running.
func (p Parts) Start(ctx context.Context, name string) error {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	if instance.Running() {
		return nil
	}
	if err := p.API.Do(ctx, "PUT", instancePath(name)+"/state", map[string]any{"action": "start"}); err != nil {
		return fmt.Errorf("start %s: %w", name, err)
	}
	return nil
}

// Restart restarts a running container (a new env file or token takes effect) and starts a stopped one.
func (p Parts) Restart(ctx context.Context, name string) error {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	if !instance.Running() {
		return p.Start(ctx, name)
	}
	if err := p.Stop(ctx, name); err != nil {
		return err
	}
	return p.Start(ctx, name)
}

// Stop stops a container, forced once StopTimeout passed.
func (p Parts) Stop(ctx context.Context, name string) error {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil || !found || !instance.Running() {
		return err
	}
	timeout := int(p.StopTimeout / time.Second)
	if timeout <= 0 {
		timeout = 30
	}
	if err := p.API.Do(ctx, "PUT", instancePath(name)+"/state", map[string]any{"action": "stop", "timeout": timeout}); err == nil {
		return nil
	}
	if err := p.API.Do(ctx, "PUT", instancePath(name)+"/state", map[string]any{"action": "stop", "force": true}); err != nil {
		return fmt.Errorf("stop %s: %w", name, err)
	}
	return nil
}

// SetAutostart turns a container's start at boot on or off; nothing is written when it already is so. A container
// an update holds (its autostart kept aside until Commit or Restore) gets the kept value changed instead.
func (p Parts) SetAutostart(ctx context.Context, name string, on bool) error {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	wanted := strconv.FormatBool(on)
	key := "boot.autostart"
	if _, held := instance.Config[keyAutostart]; held {
		key = keyAutostart
	}
	if instance.Config[key] == wanted {
		return nil
	}
	instance.Config[key] = wanted
	return p.put(ctx, instance)
}

func (p Parts) put(ctx context.Context, instance Instance) error {
	body := map[string]any{
		"architecture": instance.Architecture,
		"config":       instance.Config,
		"devices":      instance.Devices,
		"ephemeral":    instance.Ephemeral,
		"profiles":     instance.Profiles,
		"stateful":     instance.Stateful,
		"description":  instance.Description,
	}
	if err := p.API.Do(ctx, "PUT", instancePath(instance.Name), body); err != nil {
		return fmt.Errorf("update %s: %w", instance.Name, err)
	}
	return nil
}

// Replace makes spec's container in place of the one of that name: the old one is stopped, gives up its network
// (its NIC, so its address and DHCP lease) and autostart, and stays as <name>-previous until Commit or Restore. The new one carries the old one's devices
// and eth0 keys that spec does not name (devices others added: an app's doorway, the dashboard's proxy). With no
// old container it is Create. It refuses while an earlier replacement is neither committed nor restored.
func (p Parts) Replace(ctx context.Context, spec Spec) error {
	if err := spec.validate(); err != nil {
		return err
	}
	previous := spec.Name + PreviousSuffix
	if held, found, err := p.Inspect(ctx, previous); err != nil {
		return err
	} else if found {
		// A replacement already began: it is this one when the new container is missing (cut short before its
		// create) or made from this image; another is refused.
		current, has, err := p.Inspect(ctx, spec.Name)
		if err != nil {
			return err
		}
		if !has {
			// Hold it again first: a previous held by an earlier Spine kept its NIC (and so its DHCP lease).
			if err := p.holdOld(ctx, previous); err != nil {
				return err
			}
			if held, _, err = p.Inspect(ctx, previous); err != nil {
				return err
			}
			if err := p.createInstance(ctx, carry(spec, held)); err != nil {
				return err
			}
			return p.Start(ctx, spec.Name)
		}
		if spec.Digest != "" && current.Config[KeyImage] == spec.Digest {
			return p.Start(ctx, spec.Name)
		}
		return fmt.Errorf("%s exists: an earlier replacement of %s is not finished", previous, spec.Name)
	}
	old, found, err := p.Inspect(ctx, spec.Name)
	if err != nil {
		return err
	}
	if !found {
		return p.Create(ctx, spec)
	}
	spec = carry(spec, old)
	if err := p.Stop(ctx, spec.Name); err != nil {
		return err
	}
	if err := p.holdOld(ctx, spec.Name); err != nil {
		return err
	}
	if err := p.API.Do(ctx, "POST", instancePath(spec.Name), map[string]string{"name": previous}); err != nil {
		return fmt.Errorf("rename %s to %s: %w", spec.Name, previous, err)
	}
	if err := p.createInstance(ctx, spec); err != nil {
		return err
	}
	return p.Start(ctx, spec.Name)
}

// IdentityOf is what names a core container across replacements: the Incus UUID of the first container of that name,
// which each replacement carries over (KeyIdentity). For any other container it is its UUID.
func IdentityOf(config map[string]string) string {
	if id := config[KeyIdentity]; id != "" {
		return id
	}
	return config["volatile.uuid"]
}

// IsPrevious is true for the old container a replacement keeps.
func IsPrevious(name string) bool {
	return strings.HasSuffix(name, PreviousSuffix)
}

// carry adds to spec what the old container has that spec does not name: its devices, eth0 keys, identity, the
// System update's hold and its autostart while held (a held old container's own value is in keyAutostart).
func carry(spec Spec, old Instance) Spec {
	config := map[string]string{}
	for key, value := range spec.Config {
		config[key] = value
	}
	if _, named := config[KeyIdentity]; !named {
		config[KeyIdentity] = IdentityOf(old.Config)
	}
	if request := old.Config[KeyRequest]; request != "" {
		if _, named := config[KeyRequest]; !named {
			config[KeyRequest] = request
		}
	}
	if _, named := config["boot.autostart"]; !named {
		autostart, held := old.Config[keyAutostart]
		if !held {
			autostart, held = old.Config["boot.autostart"]
		}
		if held && autostart != "" {
			config["boot.autostart"] = autostart
		}
	}
	spec.Config = config
	devices := map[string]map[string]string{}
	for name, device := range spec.Devices {
		devices[name] = device
	}
	for name, device := range old.Devices {
		if name == "eth0" {
			continue
		}
		if _, ok := devices[name]; !ok {
			devices[name] = device
		}
	}
	nic := map[string]string{}
	for key, value := range spec.NIC {
		nic[key] = value
	}
	if eth0, ok := heldNIC(old); ok {
		for key, value := range eth0 {
			switch key {
			case "type", "network", "name", "ipv4.address", "ipv6.address", "hwaddr", "parent", "nictype":
				continue
			}
			if _, named := nic[key]; !named {
				nic[key] = value
			}
		}
	}
	spec.Devices, spec.NIC = devices, nic
	return spec
}

// heldNIC is a container's eth0: its device, or the one holdOld kept aside.
func heldNIC(instance Instance) (map[string]string, bool) {
	if raw, held := instance.Config[keyNIC]; held {
		var eth0 map[string]string
		if json.Unmarshal([]byte(raw), &eth0) == nil && eth0 != nil {
			return eth0, true
		}
	}
	eth0, ok := instance.Devices["eth0"]
	if ok && eth0["type"] == "none" {
		return nil, false
	}
	return eth0, ok
}

// holdOld takes the stopped old container's network and autostart off, kept in its own config so Restore can give
// them back: its eth0 is masked (type none, so the default profile's NIC does not take its place), which makes Incus
// remove the NIC and release its DHCP lease before the new container asks for the same address. Done again on a
// container already held, it changes nothing.
func (p Parts) holdOld(ctx context.Context, name string) error {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	changed := false
	if _, held := instance.Config[keyNIC]; !held {
		if eth0, ok := instance.Devices["eth0"]; ok && eth0["type"] != "none" {
			raw, err := json.Marshal(eth0)
			if err != nil {
				return err
			}
			instance.Config[keyNIC] = string(raw)
			instance.Devices["eth0"] = map[string]string{"type": "none"}
			changed = true
		}
	}
	if _, held := instance.Config[keyAutostart]; !held {
		instance.Config[keyAutostart] = instance.Config["boot.autostart"]
		instance.Config["boot.autostart"] = "false"
		changed = true
	}
	if !changed {
		return nil
	}
	return p.put(ctx, instance)
}

// release gives a container back what holdOld took.
func (p Parts) release(ctx context.Context, name string) error {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	changed := false
	if raw, ok := instance.Config[keyNIC]; ok {
		var eth0 map[string]string
		if err := json.Unmarshal([]byte(raw), &eth0); err != nil || eth0 == nil {
			return fmt.Errorf("%s: the kept eth0 is unreadable", name)
		}
		instance.Devices["eth0"] = eth0
		delete(instance.Config, keyNIC)
		changed = true
	}
	if ip, ok := instance.Config[keyIPv4]; ok {
		eth0, has := instance.Devices["eth0"]
		if !has {
			eth0 = map[string]string{"type": "nic", "network": Network, "name": "eth0"}
			instance.Devices["eth0"] = eth0
		}
		eth0["ipv4.address"] = ip
		delete(instance.Config, keyIPv4)
		changed = true
	}
	if autostart, ok := instance.Config[keyAutostart]; ok {
		if autostart == "" {
			delete(instance.Config, "boot.autostart")
		} else {
			instance.Config["boot.autostart"] = autostart
		}
		delete(instance.Config, keyAutostart)
		changed = true
	}
	if !changed {
		return nil
	}
	return p.put(ctx, instance)
}

// Pending is true while a replacement of name is neither committed nor restored.
func (p Parts) Pending(ctx context.Context, name string) (bool, error) {
	_, found, err := p.Inspect(ctx, name+PreviousSuffix)
	return found, err
}

// Restore undoes a replacement: the new container is removed and the old one gets its name, address and autostart
// back and is started (start false leaves it stopped, for a caller that starts the parts in order). Any step may have
// been cut short before (a crash, a reboot): each is done only when still needed. With no replacement pending it
// only gives a held container back its address and autostart.
func (p Parts) Restore(ctx context.Context, name string, start bool) error {
	previous := name + PreviousSuffix
	if _, found, err := p.Inspect(ctx, previous); err != nil {
		return err
	} else if found {
		if current, has, err := p.Inspect(ctx, name); err != nil {
			return err
		} else if has {
			if current.Running() {
				if err := p.API.Do(ctx, "PUT", instancePath(name)+"/state", map[string]any{"action": "stop", "force": true}); err != nil {
					return fmt.Errorf("stop %s: %w", name, err)
				}
			}
			if err := p.API.Do(ctx, "DELETE", instancePath(name), nil); err != nil && !errors.Is(err, ErrNotFound) {
				return fmt.Errorf("remove the new %s: %w", name, err)
			}
		}
		if err := p.API.Do(ctx, "POST", instancePath(previous), map[string]string{"name": name}); err != nil {
			return fmt.Errorf("rename %s back to %s: %w", previous, name, err)
		}
	}
	if _, found, err := p.Inspect(ctx, name); err != nil {
		return err
	} else if !found {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	if err := p.release(ctx, name); err != nil {
		return err
	}
	if !start {
		return nil
	}
	return p.Start(ctx, name)
}

// Commit removes the old container a replacement kept, and its image when no container uses it any more. Nothing
// pending is no error, and neither is an image that stays: the replacement is finished once the old container is gone.
func (p Parts) Commit(ctx context.Context, name string) error {
	previous := name + PreviousSuffix
	instance, found, err := p.Inspect(ctx, previous)
	if err != nil || !found {
		return err
	}
	if instance.Running() {
		if err := p.API.Do(ctx, "PUT", instancePath(previous)+"/state", map[string]any{"action": "stop", "force": true}); err != nil {
			return fmt.Errorf("stop %s: %w", previous, err)
		}
	}
	if err := p.API.Do(ctx, "DELETE", instancePath(previous), nil); err != nil && !errors.Is(err, ErrNotFound) {
		return fmt.Errorf("remove %s: %w", previous, err)
	}
	p.tidyImage(ctx, name, instance.Config["volatile.base_image"])
	return nil
}

// tidyImage is PruneImage once the part itself is settled: an image that could not be removed only takes space, so
// it is said in the log and fails nothing. The image a try names is left to that try: it runs beside other parts'
// commits (youeye-api's keeper), and no container is made from the image yet.
func (p Parts) tidyImage(ctx context.Context, name, fingerprint string) {
	if named, err := os.ReadFile(TryImagePath()); err == nil && strings.TrimSpace(string(named)) == fingerprint {
		return
	}
	if err := p.PruneImage(ctx, fingerprint); err != nil {
		logging.Linef("core-part", "", "%s: its replaced image was not removed: %v", name, err)
	}
}

// PruneImage removes an image no container needs (the image of a committed -previous container). An image any
// container (stopped and -previous ones included) or container snapshot was made from stays: core parts share
// images, and a part is made again from its image. When the containers cannot all be read, nothing is removed.
func (p Parts) PruneImage(ctx context.Context, fingerprint string) error {
	if fingerprint == "" || strings.ContainsAny(fingerprint, "/?#") {
		return nil
	}
	found, err := p.API.Get(ctx, "/1.0/images/"+fingerprint, nil)
	if err != nil || !found {
		return err
	}
	needed, err := p.imageNeeded(ctx, fingerprint)
	if err != nil {
		return fmt.Errorf("image %.12s stays: %w", fingerprint, err)
	}
	if needed {
		return nil
	}
	if err := p.API.Do(ctx, "DELETE", "/1.0/images/"+fingerprint, nil); err != nil && !errors.Is(err, ErrNotFound) {
		return fmt.Errorf("remove image %.12s: %w", fingerprint, err)
	}
	return nil
}

// HasImage is true while Incus holds the image.
func (p Parts) HasImage(ctx context.Context, fingerprint string) (bool, error) {
	return p.API.Get(ctx, "/1.0/images/"+fingerprint, nil)
}

// imageNeeded is true when a container or container snapshot of any project was made from the image. It asks the
// containers: Incus leaves an image's own used_by empty, also while containers made from it run.
func (p Parts) imageNeeded(ctx context.Context, fingerprint string) (bool, error) {
	var instances []struct {
		Name      string            `json:"name"`
		Config    map[string]string `json:"config"`
		Snapshots []struct {
			Config map[string]string `json:"config"`
		} `json:"snapshots"`
	}
	found, err := p.API.Get(ctx, "/1.0/instances?recursion=2&all-projects=true", &instances)
	if err != nil {
		return false, fmt.Errorf("list the containers: %w", err)
	}
	if !found {
		return false, errors.New("list the containers: no answer")
	}
	for _, instance := range instances {
		// Incus lists a container it cannot read with its name and no configuration.
		if len(instance.Config) == 0 {
			return false, fmt.Errorf("the container %s cannot be read", instance.Name)
		}
		if instance.Config["volatile.base_image"] == fingerprint {
			return true, nil
		}
		for _, snapshot := range instance.Snapshots {
			if snapshot.Config["volatile.base_image"] == fingerprint {
				return true, nil
			}
		}
	}
	return false, nil
}

// ImageDigest is the OCI manifest digest a core container was made from ("" for one made otherwise).
func (p Parts) ImageDigest(ctx context.Context, name string) (string, bool, error) {
	instance, found, err := p.Inspect(ctx, name)
	if err != nil || !found {
		return "", found, err
	}
	return instance.Config[KeyImage], true, nil
}

// SortedKeys is a helper for stable output.
func SortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
