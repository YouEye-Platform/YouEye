package cmd

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// freshCoreFixture is a fresh install's three core containers on an in-memory Incus, each made from the image its
// release file holds, and the image records Spine wrote when it loaded those files.
type freshCoreFixture struct {
	api     *coreparttest.API
	release releasecache.CoreRelease
	digests map[string]string // container -> image digest
}

func newFreshCoreFixture(t *testing.T) *freshCoreFixture {
	t.Helper()
	state := corepart.StateRoot
	corepart.StateRoot = filepath.Join(t.TempDir(), "state")
	t.Cleanup(func() { corepart.StateRoot = state })
	oldParts := coreHostParts
	t.Cleanup(func() { coreHostParts = oldParts })

	cpFile, uiFile := strings.Repeat("a", 64), strings.Repeat("b", 64)
	cpImage, uiImage := "sha256:"+strings.Repeat("c", 64), "sha256:"+strings.Repeat("d", 64)
	if err := corepart.SaveArtifactDigest(cpFile, cpImage); err != nil {
		t.Fatal(err)
	}
	if err := corepart.SaveArtifactDigest(uiFile, uiImage); err != nil {
		t.Fatal(err)
	}
	f := &freshCoreFixture{api: coreparttest.New(), digests: map[string]string{
		corepart.Control: cpImage, corepart.Identity: cpImage, corepart.UI: uiImage,
	}}
	for name, digest := range f.digests {
		f.api.Instances[name] = &coreparttest.Instance{Name: name, Status: "Running",
			Config: map[string]string{corepart.KeyImage: digest}, Devices: map[string]map[string]string{}}
	}
	f.release = releasecache.CoreRelease{Members: []releasecache.CoreMember{
		{Role: "spine", Artifact: releasecache.CoreBlob{SHA256: strings.Repeat("e", 64)}},
		{Role: "cp", Artifact: releasecache.CoreBlob{SHA256: cpFile}},
		{Role: "ui", Artifact: releasecache.CoreBlob{SHA256: uiFile}},
	}}
	coreHostParts = f.api.Parts
	return f
}

// The checks first deploy and health run on a fresh install, unreplaced, against an Incus that has the containers:
// a zero checkpoint ("core parts are unavailable") failed every fresh install.
func TestFreshCoreContainersVerifyAgainstIncus(t *testing.T) {
	f := newFreshCoreFixture(t)
	if err := verifyFreshCoreContainers(context.Background(), coreHostParts(), f.release); err != nil {
		t.Fatalf("fresh core containers refused: %v", err)
	}
	for _, member := range f.release.Members[1:] {
		names := []string{corepart.Control, corepart.Identity}
		if member.Role == "ui" {
			names = []string{corepart.UI}
		}
		for _, name := range names {
			found, err := coreInstalledPayloadCheck(context.Background(), name, member.Artifact.SHA256, systemupdate.CorePayloadStrict)
			if err != nil || found.Differs() {
				t.Fatalf("installed check of %s: %v (%s)", name, err, found.Summary())
			}
		}
	}
}

func TestFreshCoreContainersRefuseAnotherImage(t *testing.T) {
	for _, name := range []string{corepart.Control, corepart.Identity, corepart.UI} {
		t.Run(name, func(t *testing.T) {
			f := newFreshCoreFixture(t)
			f.api.Instances[name].Config[corepart.KeyImage] = "sha256:" + strings.Repeat("f", 64)
			err := verifyFreshCoreContainers(context.Background(), coreHostParts(), f.release)
			if err == nil || !strings.Contains(err.Error(), "verify installed "+name) {
				t.Fatalf("another image in %s: %v, want a refusal", name, err)
			}
			member := map[string]string{corepart.Control: "cp", corepart.Identity: "cp", corepart.UI: "ui"}[name]
			for _, m := range f.release.Members {
				if m.Role != member {
					continue
				}
				_, err := coreInstalledPayloadCheck(context.Background(), name, m.Artifact.SHA256, systemupdate.CorePayloadStrict)
				if _, ok := err.(*systemupdate.CorePayloadDifferenceError); !ok {
					t.Fatalf("installed check of %s: %v, want a payload difference", name, err)
				}
			}
		})
	}
}

func TestFreshCoreContainersRefuseAMissingContainer(t *testing.T) {
	f := newFreshCoreFixture(t)
	delete(f.api.Instances, corepart.Identity)
	err := verifyFreshCoreContainers(context.Background(), coreHostParts(), f.release)
	if err == nil || !strings.Contains(err.Error(), "youeye-id is missing") {
		t.Fatalf("missing YouEye ID: %v, want a refusal", err)
	}
}
