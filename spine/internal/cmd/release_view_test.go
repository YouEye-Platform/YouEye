package cmd

import (
	"reflect"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/releasecache"
)

func viewTree(c string) string   { return strings.Repeat(c, 40) }
func viewSHA256(c string) string { return strings.Repeat(c, 64) }

// viewRelease is the shape of 0.6.11 as published: the image parts reused from
// 0.6.7-dev.1, Spine and CP from 0.6.11-dev.5, the UI built with the release.
// oldShape adds the build names; release says where each reused file lives
// (dev and alpha documents; beta and stable copy the files and say nothing).
func viewRelease(version, build string, oldShape bool, release func(origin string) string) releasecache.CoreRelease {
	r := releasecache.CoreRelease{Version: version, Tag: "youeye-v" + version, SourceTree: viewTree("b"), Sequence: 1795042574}
	if oldShape {
		r.Build = build
	}
	for _, part := range []struct{ role, origin, tree, sha string }{
		{"appliance", "0.6.7-dev.1", viewTree("6"), viewSHA256("1")},
		{"spine", "0.6.11-dev.5", viewTree("0"), viewSHA256("2")},
		{"cp", "0.6.11-dev.5", viewTree("0"), viewSHA256("3")},
		{"ui", build, viewTree("b"), viewSHA256("4")},
	} {
		m := releasecache.CoreMember{Role: part.role, SourceTree: part.tree, Artifact: releasecache.CoreBlob{Name: part.role, SHA256: part.sha, SizeBytes: 1}}
		if oldShape {
			m.BuildVersion = part.origin
		}
		if release != nil {
			m.Artifact.Release = release(part.origin)
		}
		r.Members = append(r.Members, m)
	}
	return r
}

func shownParts(r releasecache.CoreRelease) map[string]string {
	out := map[string]string{}
	for _, m := range r.Members {
		out[m.Role] = partVersion(r, m)
	}
	return out
}

// A box shows its release's version per part, or the release a part was
// reused from: by its full name on dev, by its line elsewhere, and never a dev
// name on a promoted channel.
func TestPartVersionNamesReleasesNotBuilds(t *testing.T) {
	devTag := func(origin string) string {
		if origin == "0.6.11-dev.6" {
			return "" // built with this release: next to the document
		}
		return "youeye-v" + origin
	}
	alphaTag := func(origin string) string { return "youeye-v" + origin } // every file lives in a dev release
	cases := []struct {
		name string
		r    releasecache.CoreRelease
		want map[string]string
	}{
		{"old-shape dev", viewRelease("0.6.11-dev.6", "0.6.11-dev.6", true, devTag),
			map[string]string{"appliance": "from 0.6.7-dev.1", "spine": "from 0.6.11-dev.5", "cp": "from 0.6.11-dev.5", "ui": "0.6.11-dev.6"}},
		{"old-shape alpha", viewRelease("0.6.11-alpha.1", "0.6.11-dev.6", true, alphaTag),
			map[string]string{"appliance": "from 0.6.7", "spine": "0.6.11-alpha.1", "cp": "0.6.11-alpha.1", "ui": "0.6.11-alpha.1"}},
		{"old-shape stable", viewRelease("0.6.11", "0.6.11-dev.6", true, nil),
			map[string]string{"appliance": "from 0.6.7", "spine": "0.6.11", "cp": "0.6.11", "ui": "0.6.11"}},
		{"new-shape dev", viewRelease("0.6.11-dev.6", "0.6.11-dev.6", false, devTag),
			map[string]string{"appliance": "from 0.6.7-dev.1", "spine": "from 0.6.11-dev.5", "cp": "from 0.6.11-dev.5", "ui": "0.6.11-dev.6"}},
		{"new-shape alpha", viewRelease("0.6.11-alpha.1", "0.6.11-dev.6", false, alphaTag),
			map[string]string{"appliance": "from 0.6.7", "spine": "0.6.11-alpha.1", "cp": "0.6.11-alpha.1", "ui": "0.6.11-alpha.1"}},
		// Beta and stable copy the files: a new-shape document cannot say where
		// a reused part came from, so it is shown as part of the release.
		{"new-shape stable", viewRelease("0.6.11", "0.6.11-dev.6", false, nil),
			map[string]string{"appliance": "0.6.11", "spine": "0.6.11", "cp": "0.6.11", "ui": "0.6.11"}},
	}
	for _, c := range cases {
		if got := shownParts(c.r); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
		if !strings.Contains(c.r.Version, "-dev.") {
			for role, shown := range shownParts(c.r) {
				if strings.Contains(shown, "-dev.") {
					t.Errorf("%s: %s shows a dev name: %s", c.name, role, shown)
				}
			}
		}
	}
}

func TestReleaseVersionLines(t *testing.T) {
	old := viewRelease("0.6.11", "0.6.11-dev.6", true, nil)
	got := releaseVersionLines(old, false, false)
	want := []versionLine{{"YouEye", "0.6.11"}, {"System image", "from 0.6.7"}, {"Spine", "0.6.11"}, {"Control Panel", "0.6.11"}, {"UI", "0.6.11"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("old shape: %v", got)
	}
	for _, line := range got {
		if strings.Contains(line.Value, "build") || strings.Contains(line.Value, "-dev.") {
			t.Fatalf("a stable box shows a build: %v", line)
		}
	}

	// A clean dev document: the UI built with it, Spine and CP reused from
	// dev.4 of the line, the image from 0.6.7-dev.1.
	clean := viewRelease("0.6.13-dev.5", "0.6.13-dev.5", false, func(origin string) string {
		switch origin {
		case "0.6.13-dev.5":
			return ""
		case "0.6.11-dev.5":
			return "youeye-v0.6.13-dev.4"
		}
		return "youeye-v" + origin
	})
	got = releaseVersionLines(clean, true, true)
	want = []versionLine{{"YouEye", "0.6.13-dev.5 (installing)"}, {"System image", "from 0.6.7-dev.1"}, {"Spine", "from 0.6.13-dev.4"}, {"Control Panel", "from 0.6.13-dev.4"}, {"UI", "0.6.13-dev.5"}}
	if !reflect.DeepEqual(got[:5], want) {
		t.Fatalf("new shape: %v", got[:5])
	}
	details := map[string]string{}
	for _, line := range got[5:] {
		details[line.Label] = line.Value
	}
	if details["Release tree"] != viewTree("b") || details["Image identity"] != "" {
		t.Fatalf("details: %v", details)
	}
	if details["ui"] != "0.6.13-dev.5 · tree bbbbbbbb · sha256 444444444444" || details["appliance"] != "from 0.6.7-dev.1 · tree 66666666 · sha256 111111111111" {
		t.Fatalf("member details: %v", details)
	}
}

// Short output shows the 0.Y.Z numbering ("0.7", "0.7 Dev 5"); --verbose keeps the full names.
func TestReleaseVersionLinesShowTheNumbering(t *testing.T) {
	dev := viewRelease("0.7.0-dev.5", "0.7.0-dev.5", false, func(origin string) string {
		switch origin {
		case "0.7.0-dev.5":
			return ""
		case "0.6.11-dev.5":
			return "youeye-v0.7.0-dev.4"
		}
		return "youeye-v" + origin
	})
	got := releaseVersionLines(dev, false, false)
	want := []versionLine{{"YouEye", "0.7 Dev 5"}, {"System image", "from 0.6.7 Dev 1"}, {"Spine", "from 0.7 Dev 4"}, {"Control Panel", "from 0.7 Dev 4"}, {"UI", "0.7 Dev 5"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("short: %v", got)
	}
	got = releaseVersionLines(dev, true, true)
	want = []versionLine{{"YouEye", "0.7.0-dev.5 (installing)"}, {"System image", "from 0.6.7-dev.1"}, {"Spine", "from 0.7.0-dev.4"}, {"Control Panel", "from 0.7.0-dev.4"}, {"UI", "0.7.0-dev.5"}}
	if !reflect.DeepEqual(got[:5], want) {
		t.Fatalf("verbose: %v", got[:5])
	}

	stable := viewRelease("0.7.0", "0.7.0-dev.6", true, nil)
	for _, line := range releaseVersionLines(stable, false, false) {
		if line.Value != "0.7" && !strings.HasPrefix(line.Value, "from ") {
			t.Errorf("stable 0.7.0 shows %v", line)
		}
	}
	if got := shownReleaseText("Running (0.7.0)", false); got != "Running (0.7)" {
		t.Errorf("short CP status: %q", got)
	}
	if got := shownReleaseText("Running (0.7.0)", true); got != "Running (0.7.0)" {
		t.Errorf("verbose CP status: %q", got)
	}
}

// What runs in a service container is named by the release when its tree (or,
// for a CP built before trees, its build name) is the release's part.
func TestContainerRelease(t *testing.T) {
	r := viewRelease("0.6.11", "0.6.11-dev.6", true, nil)
	for _, c := range []struct{ version, tree, want string }{
		{"0.6.11-dev.5", viewTree("0"), "0.6.11"},
		{"0.6.11-dev.5", "", "0.6.11"},
		{"0.6.12-dev.1", viewTree("9"), "not the installed release's: tree 99999999"},
	} {
		if got := containerRelease(&r, "cp", c.version, c.tree); got != c.want {
			t.Errorf("%s %s: %q, want %q", c.version, c.tree, got, c.want)
		}
	}
	if got := containerRelease(nil, "cp", "0.0.0", ""); got != "v0.0.0" {
		t.Errorf("without a release: %q", got)
	}
}

func TestSpineIsNamedByItsRelease(t *testing.T) {
	r := viewRelease("0.6.11-alpha.1", "0.6.11-dev.6", true, func(origin string) string { return "youeye-v" + origin })
	m, _ := r.Member("spine")
	identity := releaseSpineIdentity(r, m)
	if identity.shown() != "of YouEye 0.6.11-alpha.1" || identity.Version != "0.6.11-dev.5" {
		t.Fatalf("%q %q", identity.shown(), identity.Version)
	}
	dev := viewRelease("0.6.11-dev.6", "0.6.11-dev.6", true, func(origin string) string { return "youeye-v" + origin })
	m, _ = dev.Member("spine")
	if got := releaseSpineIdentity(dev, m).shown(); got != "of YouEye 0.6.11-dev.5" {
		t.Fatalf("reused on dev: %q", got)
	}
	if got := (spineIdentity{SHA256: viewSHA256("a"), Version: "0.6.12-dev.1"}).shown(); got != "0.6.12-dev.1" {
		t.Fatalf("installed by hand: %q", got)
	}
}

func TestStatusListVersions(t *testing.T) {
	for _, c := range []struct {
		version  string
		numbered bool
		want     string
	}{
		{"0.7.0-dev.9058", true, "0.7 Dev 9058"},
		{"0.7.1", true, "0.7.1"},
		{"0.7.0", true, "0.7"},
		{"18.7", false, "v18.7"},
		{"0.7.0", false, "v0.7.0"},
		{"", true, ""},
	} {
		if got := statusVersion(c.version, c.numbered); got != c.want {
			t.Errorf("statusVersion(%q, %v) = %q, want %q", c.version, c.numbered, got, c.want)
		}
	}
	for _, c := range []struct {
		app  map[string]interface{}
		want bool
	}{
		{map[string]interface{}{"id": "spine", "releaseNumbering": true}, true},
		{map[string]interface{}{"id": "notes", "integration": "native"}, true},
		{map[string]interface{}{"id": "notes", "type": "native"}, true},
		{map[string]interface{}{"id": "immich", "type": "oci"}, false},
	} {
		if got := appNumbered(c.app); got != c.want {
			t.Errorf("appNumbered(%v) = %v, want %v", c.app, got, c.want)
		}
	}
	if !releaseNumberedServices["spine"] || !releaseNumberedServices["pointer"] || releaseNumberedServices["postgres"] {
		t.Error("services numbered like YouEye: spine and pointer yes, postgres no")
	}
}

// `youeye version` names Spine, the Control Panel, Incus and the UI once: the apps list leaves out what the lines
// above it already named, and keeps every other app.
func TestAppVersionLinesSkipThePartsAlreadyShown(t *testing.T) {
	apps := []interface{}{
		map[string]interface{}{"id": "incus", "displayName": "Incus", "version": "7.0.2"},
		map[string]interface{}{"id": "spine", "displayName": "Spine", "version": "0.8.0-dev.9088", "releaseNumbering": true},
		map[string]interface{}{"id": "control-panel", "displayName": "Control Panel", "version": "0.8.0-dev.9088", "releaseNumbering": true},
		map[string]interface{}{"id": "postgres", "displayName": "PostgreSQL", "version": "17.6"},
		map[string]interface{}{"id": "ui", "displayName": "YouEye UI", "version": "0.8.0-dev.9088", "releaseNumbering": true},
		map[string]interface{}{"id": "chores", "displayName": "Chores", "version": "0.2.0", "integration": "native"},
		map[string]interface{}{"id": "notes", "displayName": "Notes"},
		"not an app",
	}
	shown := map[string]bool{"spine": true, "control-panel": true, "incus": true, "ui": true}
	got := appVersionLines(apps, shown, false)
	want := []versionLine{{"PostgreSQL", "17.6"}, {"Chores", "0.2"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("appVersionLines = %#v, want %#v", got, want)
	}
	// Without an installed release the lines above name no UI, so the list keeps it; --verbose keeps full names.
	delete(shown, "ui")
	got = appVersionLines(apps, shown, true)
	want = []versionLine{{"PostgreSQL", "17.6"}, {"YouEye UI", "0.8.0-dev.9088"}, {"Chores", "0.2.0"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("appVersionLines verbose = %#v, want %#v", got, want)
	}
}
