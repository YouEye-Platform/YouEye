package cmd

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"sync"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// YouEye ID runs in its own container that the Control Panel does not list among its apps; `youeye status` must not
// call it untracked. Every container in the Control Panel's list stays tracked too.
func TestTrackedContainerNamesHoldTheCoreContainers(t *testing.T) {
	apps := []interface{}{
		map[string]interface{}{"id": "caddy", "containers": []interface{}{map[string]interface{}{"name": "youeye-caddy"}}},
	}
	tracked := trackedContainerNames(apps)
	for _, name := range []string{corepart.Control, corepart.Identity, corepart.UI, "youeye-caddy"} {
		if !tracked[name] {
			t.Errorf("%s is not tracked", name)
		}
	}
	if tracked["app-other"] {
		t.Error("an unknown container is tracked")
	}
}

// youeye-api (AI agents' /mcp, which Spine makes) and youeye-drive (Drive, which the Control Panel's keeper makes)
// are the box's own system containers: `youeye app list`, `youeye container list` and `youeye status` must not call
// them untracked on every box that has them. A leftover of a replace (youeye-api-previous) is still shown.
func TestTrackedContainerNamesHoldTheAgentServerAndDrive(t *testing.T) {
	tracked := trackedContainerNames(nil)
	// Drive's name is written out on purpose: the test holds the container's real name, not the constant.
	for _, name := range []string{corepart.AgentServer, "youeye-drive"} {
		if !tracked[name] {
			t.Errorf("%s is called untracked", name)
		}
	}
	if tracked["youeye-api-previous"] || tracked["youeye-drive-previous"] {
		t.Error("a replace's leftover is hidden")
	}
}

func TestSystemContainersShowTheAgentServerAndDriveFromIncus(t *testing.T) {
	all := []incusContainer{
		{Name: "app-memos", Status: "running", IP: "10.10.0.20"},
		{Name: "youeye-drive", Status: "stopped"},
		{Name: "youeye-api-previous", Status: "stopped"},
		{Name: "youeye-api", Status: "running", IP: "10.10.0.9"},
		{Name: "youeye-control", Status: "running", IP: "10.10.0.2"},
	}
	got := systemContainers(all)
	want := []incusContainer{{Name: "youeye-api", Status: "running", IP: "10.10.0.9"}, {Name: "youeye-drive", Status: "stopped"}}
	if len(got) != len(want) {
		t.Fatalf("system containers %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("row %d: %v, want %v", i, got[i], want[i])
		}
	}
	if len(systemContainers(nil)) != 0 {
		t.Error("rows without Incus")
	}
}

// Addresses are read container by container, and only for the running ones a view shows.
func TestContainerAddressesAreReadOnlyForTheShownContainers(t *testing.T) {
	oldList, oldAddress := incusList, instanceIPv4
	t.Cleanup(func() { incusList, instanceIPv4 = oldList, oldAddress })
	incusList = func(columns string) (string, error) {
		if columns != "ns" {
			t.Errorf("incus list -c %s", columns)
		}
		return "app-memos,RUNNING\napp-old,STOPPED\nstray,RUNNING\nstray-2,RUNNING\nstray-3,RUNNING\nyoueye-api,RUNNING\n", nil
	}
	var mu sync.Mutex
	var asked []string
	instanceIPv4 = func(name string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		asked = append(asked, name)
		if name == "stray-3" {
			return "", errors.New("no address")
		}
		return map[string]string{"stray": "10.0.0.7", "stray-2": "10.0.0.8"}[name], nil
	}
	untracked := withAddresses(untrackedContainers(map[string]bool{"app-memos": true, "youeye-api": true}, getIncusContainers()))
	want := []incusContainer{{Name: "app-old", Status: "stopped"}, {Name: "stray", Status: "running", IP: "10.0.0.7"},
		{Name: "stray-2", Status: "running", IP: "10.0.0.8"}, {Name: "stray-3", Status: "running"}}
	if !reflect.DeepEqual(untracked, want) {
		t.Errorf("untracked %v, want %v", untracked, want)
	}
	sort.Strings(asked)
	if want := []string{"stray", "stray-2", "stray-3"}; !reflect.DeepEqual(asked, want) {
		t.Errorf("addresses asked for %q, want %q", asked, want)
	}
}

// One app is asked for by name; the answer is matched here too, so a Control Panel that answers with every app works.
func TestFindUnifiedAppAsksForThatApp(t *testing.T) {
	var asked []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.Query().Get("app"))
		_, _ = w.Write([]byte(`{"apps":[{"id":"caddy","displayName":"Caddy"},{"id":"paperless-ngx","displayName":"Paperless & Co"}]}`))
	}))
	defer server.Close()
	old := controlClient
	defer func() { controlClient = old }()
	controlClient = controlapi.NewClientAt(server.URL, "token")
	for _, name := range []string{"paperless-ngx", "Paperless & Co"} {
		if app := findUnifiedApp(name); app == nil || app["id"] != "paperless-ngx" {
			t.Errorf("%q: %v", name, app)
		}
	}
	if app := findUnifiedApp("missing"); app != nil {
		t.Errorf("missing: %v", app)
	}
	if want := []string{"paperless-ngx", "Paperless & Co", "missing"}; !reflect.DeepEqual(asked, want) {
		t.Errorf("asked for %q, want %q", asked, want)
	}
}
