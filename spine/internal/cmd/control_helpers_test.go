package cmd

import (
	"testing"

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
