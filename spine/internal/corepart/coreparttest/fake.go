// Package coreparttest is an in-memory Incus for tests of the core parts: instances and images behind the
// corepart.API calls, with the refusals of the real one that matter here (a name taken, a running instance renamed
// or deleted, one static address on two NICs), and the bridge's DHCP leases: a lease stays with its MAC until the NIC
// is removed (the device masked or gone, the instance deleted), and while another MAC holds the lease of a static
// address, dnsmasq gives a starting container a dynamic one instead.
package coreparttest

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// Instance is a container in the fake.
type Instance struct {
	Name    string                       `json:"name"`
	Status  string                       `json:"status"`
	Config  map[string]string            `json:"config"`
	Devices map[string]map[string]string `json:"devices"`
	// Profiles and the writable fields a PUT carries.
	Profiles []string `json:"profiles"`
	// Address is eth0's IPv4 address while it runs.
	Address string `json:"address,omitempty"`
	// Snapshots are the container's snapshots (only in the list with recursion=2, as in the real one).
	Snapshots []Snapshot `json:"-"`
}

// Snapshot is an instance snapshot in the fake.
type Snapshot struct {
	Name   string            `json:"name"`
	Config map[string]string `json:"config"`
}

// Image is an image in the fake.
type Image struct {
	Fingerprint string
	Aliases     []string
}

// API is the fake Incus.
type API struct {
	mu        sync.Mutex
	Instances map[string]*Instance
	Images    map[string]*Image
	// Calls lists every change, "METHOD path".
	Calls []string
	// Fail makes a change fail when "METHOD path" starts with a key (once each, then the key is removed).
	Fail map[string]error
	// FailGet makes a read fail while its path starts with a key.
	FailGet map[string]error
	// Leases are the bridge's DHCP leases, MAC to address.
	Leases map[string]string
	uuid   int
	mac    int
}

// New is an empty fake.
func New() *API {
	return &API{Instances: map[string]*Instance{}, Images: map[string]*Image{}, Fail: map[string]error{}, FailGet: map[string]error{}, Leases: map[string]string{}}
}

// Parts is corepart.Parts on the fake.
func (a *API) Parts() corepart.Parts { return corepart.Parts{API: a} }

// AddImage adds an image.
func (a *API) AddImage(fingerprint string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.Images[fingerprint] = &Image{Fingerprint: fingerprint}
}

// Instance is a copy of a container, or nil.
func (a *API) Instance(name string) *Instance {
	a.mu.Lock()
	defer a.mu.Unlock()
	i, ok := a.Instances[name]
	if !ok {
		return nil
	}
	raw, _ := json.Marshal(i)
	var out Instance
	_ = json.Unmarshal(raw, &out)
	return &out
}

// Names are the containers' names, sorted.
func (a *API) Names() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	names := make([]string, 0, len(a.Instances))
	for name := range a.Instances {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Get implements corepart.API.
func (a *API) Get(_ context.Context, path string, into any) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for prefix, err := range a.FailGet {
		if strings.HasPrefix(path, prefix) {
			return false, err
		}
	}
	var value any
	switch {
	case path == "/1.0/instances?recursion=2&all-projects=true":
		type full struct {
			*Instance
			Snapshots []Snapshot `json:"snapshots"`
		}
		list := []full{}
		for _, i := range a.Instances {
			list = append(list, full{Instance: i, Snapshots: i.Snapshots})
		}
		value = list
	case strings.HasPrefix(path, "/1.0/instances/"):
		i, ok := a.Instances[strings.TrimPrefix(path, "/1.0/instances/")]
		if !ok {
			return false, nil
		}
		value = i
	case strings.HasPrefix(path, "/1.0/images/"):
		fingerprint := strings.TrimPrefix(path, "/1.0/images/")
		if _, ok := a.Images[fingerprint]; !ok {
			return false, nil
		}
		// The real one never fills an image's used_by, also while containers made from it run.
		value = map[string]any{"fingerprint": fingerprint, "used_by": nil}
	default:
		return false, fmt.Errorf("fake incus: GET %s", path)
	}
	if into == nil {
		return true, nil
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return true, err
	}
	return true, json.Unmarshal(raw, into)
}

// Do implements corepart.API.
func (a *API) Do(_ context.Context, method, path string, body any) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	call := method + " " + path
	a.Calls = append(a.Calls, call)
	for prefix, err := range a.Fail {
		if strings.HasPrefix(call, prefix) {
			delete(a.Fail, prefix)
			return err
		}
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	switch {
	case method == "POST" && path == "/1.0/instances":
		var req struct {
			Name   string `json:"name"`
			Source struct {
				Fingerprint string `json:"fingerprint"`
			} `json:"source"`
			Config   map[string]string            `json:"config"`
			Devices  map[string]map[string]string `json:"devices"`
			Profiles []string                     `json:"profiles"`
		}
		if err := json.Unmarshal(raw, &req); err != nil {
			return err
		}
		if _, ok := a.Instances[req.Name]; ok {
			return fmt.Errorf("instance %q already exists", req.Name)
		}
		if _, ok := a.Images[req.Source.Fingerprint]; !ok {
			return fmt.Errorf("image %q: %w", req.Source.Fingerprint, corepart.ErrNotFound)
		}
		if err := a.addressFree(req.Name, req.Devices); err != nil {
			return err
		}
		a.uuid++
		config := map[string]string{"volatile.uuid": fmt.Sprintf("uuid-%d", a.uuid), "volatile.base_image": req.Source.Fingerprint}
		for k, v := range req.Config {
			config[k] = v
		}
		if req.Devices == nil {
			req.Devices = map[string]map[string]string{}
		}
		a.Instances[req.Name] = &Instance{Name: req.Name, Status: "Stopped", Config: config, Devices: req.Devices, Profiles: req.Profiles}
		a.nicChanged(a.Instances[req.Name], nil)
		return nil
	case strings.HasPrefix(path, "/1.0/instances/") && strings.HasSuffix(path, "/state") && method == "PUT":
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/1.0/instances/"), "/state")
		i, ok := a.Instances[name]
		if !ok {
			return fmt.Errorf("%s: %w", name, corepart.ErrNotFound)
		}
		var req struct {
			Action string `json:"action"`
		}
		_ = json.Unmarshal(raw, &req)
		switch req.Action {
		case "start":
			if err := a.addressFree(name, i.Devices); err != nil {
				return err
			}
			i.Status = "Running"
			a.dhcp(i)
		case "stop":
			i.Status, i.Address = "Stopped", ""
		default:
			return fmt.Errorf("fake incus: action %q", req.Action)
		}
		return nil
	case strings.HasPrefix(path, "/1.0/instances/"):
		name := strings.TrimPrefix(path, "/1.0/instances/")
		i, ok := a.Instances[name]
		if !ok {
			return fmt.Errorf("%s: %w", name, corepart.ErrNotFound)
		}
		switch method {
		case "DELETE":
			if i.Status == "Running" {
				return fmt.Errorf("%s is running", name)
			}
			delete(a.Leases, i.Config["volatile.eth0.hwaddr"])
			delete(a.Instances, name)
			return nil
		case "POST":
			var req struct {
				Name string `json:"name"`
			}
			_ = json.Unmarshal(raw, &req)
			if i.Status == "Running" {
				return fmt.Errorf("renaming of running instance %s not allowed", name)
			}
			if _, taken := a.Instances[req.Name]; taken {
				return fmt.Errorf("instance %q already exists", req.Name)
			}
			delete(a.Instances, name)
			i.Name = req.Name
			a.Instances[req.Name] = i
			return nil
		case "PUT":
			var req struct {
				Config   map[string]string            `json:"config"`
				Devices  map[string]map[string]string `json:"devices"`
				Profiles []string                     `json:"profiles"`
			}
			if err := json.Unmarshal(raw, &req); err != nil {
				return err
			}
			if err := a.addressFree(name, req.Devices); err != nil {
				return err
			}
			before := i.Devices["eth0"]
			i.Config, i.Devices, i.Profiles = req.Config, req.Devices, req.Profiles
			if i.Config == nil {
				i.Config = map[string]string{}
			}
			if i.Devices == nil {
				i.Devices = map[string]map[string]string{}
			}
			a.nicChanged(i, before)
			return nil
		}
	case method == "DELETE" && strings.HasPrefix(path, "/1.0/images/"):
		fingerprint := strings.TrimPrefix(path, "/1.0/images/")
		if _, ok := a.Images[fingerprint]; !ok {
			return fmt.Errorf("image: %w", corepart.ErrNotFound)
		}
		delete(a.Images, fingerprint)
		return nil
	}
	return fmt.Errorf("fake incus: %s", call)
}

// addressFree refuses a static address another container's NIC holds (Incus does so even for a stopped one).
func (a *API) addressFree(name string, devices map[string]map[string]string) error {
	ip := devices["eth0"]["ipv4.address"]
	if ip == "" {
		return nil
	}
	for other, i := range a.Instances {
		if other != name && i.Devices["eth0"]["ipv4.address"] == ip {
			return fmt.Errorf("IPv4 address %s already defined on another NIC (%s)", ip, other)
		}
	}
	return nil
}

func nic(device map[string]string) bool { return device != nil && device["type"] == "nic" }

// nicChanged follows Incus when eth0 is added, removed or masked: a removed NIC's lease is released and its MAC
// (volatile.eth0.hwaddr) goes; an added one gets a new MAC.
func (a *API) nicChanged(i *Instance, before map[string]string) {
	now := i.Devices["eth0"]
	if nic(before) && !nic(now) {
		delete(a.Leases, i.Config["volatile.eth0.hwaddr"])
		delete(i.Config, "volatile.eth0.hwaddr")
	}
	if nic(now) && i.Config["volatile.eth0.hwaddr"] == "" {
		a.mac++
		i.Config["volatile.eth0.hwaddr"] = fmt.Sprintf("00:16:3e:00:00:%02x", a.mac)
	}
}

// dhcp gives a started container its address as dnsmasq would: the static one unless another MAC's lease holds it.
func (a *API) dhcp(i *Instance) {
	i.Address = ""
	eth0 := i.Devices["eth0"]
	if !nic(eth0) {
		return
	}
	mac := i.Config["volatile.eth0.hwaddr"]
	want := eth0["ipv4.address"]
	for other, ip := range a.Leases {
		if want != "" && other != mac && ip == want {
			want = ""
		}
	}
	if want == "" {
		a.uuid++
		want = fmt.Sprintf("dynamic-%d", a.uuid)
	}
	a.Leases[mac] = want
	i.Address = want
}
