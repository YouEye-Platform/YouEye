package container

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// bindFixtureImage records that the appliance member with this digest stands
// for image, as a box does once it has seen the release's bundle manifest.
func bindFixtureImage(t *testing.T, applianceSHA256 string, image appliance.Manifest) {
	t.Helper()
	root := t.TempDir()
	old := systemupdate.InstalledCoreImageBinder
	systemupdate.InstalledCoreImageBinder = func() systemupdate.CoreImageBinder { return systemupdate.CoreImageBinder{Root: root} }
	t.Cleanup(func() { systemupdate.InstalledCoreImageBinder = old })
	raw, _ := json.Marshal(map[string]string{"schema": "youeye.core-image-binding.v1", "appliance_sha256": applianceSHA256,
		"image_version": image.ImageVersion, "build_id": image.BuildID, "source_tree": image.SourceTree})
	if err := os.MkdirAll(filepath.Join(root, "image-bindings"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "image-bindings", applianceSHA256+".json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestParseInstalledIdentity(t *testing.T) {
	tree := strings.Repeat("a", 40)
	for raw, want := range map[string]InstalledIdentity{
		`{"version":"0.6.12-dev.3","source_tree":"` + tree + `"}`: {Version: "0.6.12-dev.3", SourceTree: tree},
		`{"version":"0.6.11-dev.6"}`:                              {Version: "0.6.11-dev.6"},
		`{"version":" 0.6.13 ","source_tree":"not a tree","x":1}`: {Version: "0.6.13"},
		`{"version":"0.6.13","source_tree":"` + tree[:39] + `"}`:  {Version: "0.6.13"},
		`not json`: {},
		`{}`:       {},
	} {
		if got := ParseInstalledIdentity([]byte(raw)); got != want {
			t.Errorf("%s: %+v", raw, got)
		}
	}
}
