package corepart_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
)

func tried(fingerprint, digest, marker string) corepart.Spec {
	s := spec(fingerprint, digest)
	s.Config = map[string]string{corepart.KeyTry: "true", corepart.KeyTryMarker: marker}
	return s
}

// What makes a part from the release (a deploy) undoes a try first: a pending one gives the release's container
// back, stopped, with the marker the try kept; a kept one is reported, for the caller to replace; a part that runs no
// tried image is left alone.
func TestUndoTry(t *testing.T) {
	oldState := corepart.StateRoot
	corepart.StateRoot = filepath.Join(t.TempDir(), "state")
	t.Cleanup(func() { corepart.StateRoot = oldState })
	ctx := context.Background()
	incus := coreparttest.New()
	for _, fp := range []string{"fp-1", "fp-2", "fp-3"} {
		incus.AddImage(fp)
	}
	parts := incus.Parts()
	if err := parts.Create(ctx, spec("fp-1", "sha256:one")); err != nil {
		t.Fatal(err)
	}
	if tried, still, err := parts.UndoTry(ctx, corepart.Control); err != nil || tried || still {
		t.Fatalf("no try: %v %v %v", tried, still, err)
	}
	if _, err := corepart.WriteFile(corepart.MarkerPath(corepart.Control), []byte("try marker")); err != nil {
		t.Fatal(err)
	}
	if err := parts.Replace(ctx, tried("fp-2", "sha256:two", "release marker")); err != nil {
		t.Fatal(err)
	}
	if tried, still, err := parts.UndoTry(ctx, corepart.Control); err != nil || !tried || still {
		t.Fatalf("pending try: %v %v %v", tried, still, err)
	}
	back := incus.Instance(corepart.Control)
	if back.Config[corepart.KeyImage] != "sha256:one" || back.Status != "Stopped" || back.Devices["eth0"]["ipv4.address"] == "" || back.Config["boot.autostart"] != "true" {
		t.Fatalf("the release's container %+v", back)
	}
	if incus.Instance(corepart.Control+corepart.PreviousSuffix) != nil {
		t.Fatal("a -previous is left")
	}
	if _, ok := incus.Images["fp-2"]; ok {
		t.Fatal("the tried image is left")
	}
	if raw, _ := os.ReadFile(corepart.MarkerPath(corepart.Control)); string(raw) != "release marker" {
		t.Fatalf("marker %q", raw)
	}
	// A kept try: nothing to give back, the caller makes the part from the release.
	if err := parts.Replace(ctx, tried("fp-3", "sha256:three", "release marker")); err != nil {
		t.Fatal(err)
	}
	if err := parts.Commit(ctx, corepart.Control); err != nil {
		t.Fatal(err)
	}
	if tried, still, err := parts.UndoTry(ctx, corepart.Control); err != nil || !tried || !still {
		t.Fatalf("kept try: %v %v %v", tried, still, err)
	}
	if now := incus.Instance(corepart.Control); now.Config[corepart.KeyImage] != "sha256:three" || now.Status != "Running" {
		t.Fatalf("a kept try changed: %+v", now)
	}
}
