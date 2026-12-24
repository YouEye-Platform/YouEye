package coretry

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
)

const (
	releaseDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
	tryDigest     = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
	otherDigest   = "sha256:3333333333333333333333333333333333333333333333333333333333333333"
	uiDigest      = "sha256:4444444444444444444444444444444444444444444444444444444444444444"
)

var images = map[string]corepart.Image{
	"release.tar": {Fingerprint: "fp-release", Digest: releaseDigest},
	"try.tar":     {Fingerprint: "fp-try", Digest: tryDigest},
	"other.tar":   {Fingerprint: "fp-other", Digest: otherDigest},
	"ui.tar":      {Fingerprint: "fp-ui-release", Digest: uiDigest},
}

var addresses = map[string]string{corepart.Control: "10.9.0.2", corepart.Identity: "10.9.0.3", corepart.UI: "10.9.0.4", corepart.AgentServer: "10.9.0.5"}

type box struct {
	incus   *coreparttest.API
	runner  Runner
	schemas []string
	ready   map[string]error
	idle    error
	held    int
	release int
}

// tryAt is the fixed time of a try's schema request in these tests.
var tryAt = time.Unix(1700000000, 0)

const tryRequest = "try-2222222222222222-1700000000"

const releaseMarker = `{"schema":"youeye.core-component.v1","role":"cp","requestId":"install-abc","manifestSHA256":"` +
	"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" + `","artifactSHA256":"` +
	"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" + `"}`

func spec(name string, image corepart.Image) corepart.Spec {
	return corepart.Spec{Name: name, Fingerprint: image.Fingerprint, Digest: image.Digest, IP: addresses[name], Command: "node server.js",
		Devices: map[string]map[string]string{"youeye-etc": {"type": "disk", "source": "/x", "path": "/etc/youeye"}}}
}

// newBox is a set-up box: the three core containers from the release's image, the Control Panel's marker written.
func newBox(t *testing.T) *box {
	t.Helper()
	oldState, oldData := corepart.StateRoot, corepart.DataRoot
	corepart.StateRoot, corepart.DataRoot = filepath.Join(t.TempDir(), "state"), filepath.Join(t.TempDir(), "data")
	t.Cleanup(func() { corepart.StateRoot, corepart.DataRoot = oldState, oldData })
	if _, err := corepart.WriteFile(corepart.MarkerPath(corepart.Control), []byte(releaseMarker)); err != nil {
		t.Fatal(err)
	}
	b := &box{incus: coreparttest.New(), ready: map[string]error{}}
	b.incus.AddImage("fp-release")
	b.incus.AddImage("fp-ui-release")
	parts := b.incus.Parts()
	ctx := context.Background()
	for _, name := range []string{corepart.Control, corepart.Identity, corepart.UI} {
		image := images["release.tar"]
		if name == corepart.UI {
			image = images["ui.tar"]
		}
		if err := parts.Create(ctx, spec(name, image)); err != nil {
			t.Fatal(err)
		}
	}
	b.runner = Runner{
		Parts: parts,
		Admit: func() (func(), error) {
			if b.idle != nil {
				return nil, b.idle
			}
			b.held++
			return func() { b.held-- }, nil
		},
		Now: func() time.Time { return tryAt },
		Load: func(_ context.Context, file, expect string) (corepart.Image, error) {
			image, ok := images[filepath.Base(file)]
			if !ok || image.Digest != expect {
				return corepart.Image{}, errors.New("the file is not the image --expect names")
			}
			b.incus.AddImage(image.Fingerprint)
			return image, nil
		},
		Release: func(_ context.Context, role string) (corepart.Image, error) {
			b.release++
			if role == "ui" {
				b.incus.AddImage("fp-ui-release")
				return images["ui.tar"], nil
			}
			b.incus.AddImage("fp-release")
			return images["release.tar"], nil
		},
		Spec: func(_ context.Context, name string, image corepart.Image) (corepart.Spec, error) {
			return spec(name, image), nil
		},
		Ready: func(_ context.Context, name string) error {
			i := b.incus.Instance(name)
			if i == nil || i.Status != "Running" {
				return errors.New(name + " is not running")
			}
			// A tried image that fails its health.
			if err := b.ready[name]; err != nil && corepart.IsTry(corepart.Instance{Config: i.Config}) {
				return err
			}
			return nil
		},
		Schema: func(_ context.Context, role string) error {
			raw, _ := os.ReadFile(corepart.MarkerPath(corepart.Control))
			b.schemas = append(b.schemas, role+" "+string(raw))
			return nil
		},
	}
	return b
}

func (b *box) runs(t *testing.T, name, digest string, try bool) {
	t.Helper()
	i := b.incus.Instance(name)
	if i == nil || i.Status != "Running" || i.Config[corepart.KeyImage] != digest || corepart.IsTry(corepart.Instance{Config: i.Config}) != try {
		t.Fatalf("%s = %+v, want running %s (try %v)", name, i, digest, try)
	}
}

func (b *box) marker(t *testing.T) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(corepart.MarkerPath(corepart.Control))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// A tried Control Panel runs in both its containers beside the release's, kept stopped; its schema step runs for a
// request of its own; --undo gives the release's containers back at once and the tried image goes.
func TestTryControlAndUndo(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, tryDigest, true)
		if previous := b.incus.Instance(name + corepart.PreviousSuffix); previous == nil || previous.Status != "Stopped" || previous.Config[corepart.KeyImage] != releaseDigest {
			t.Fatalf("the release's %s is not kept: %+v", name, previous)
		}
	}
	b.runs(t, corepart.UI, uiDigest, false)
	if m := b.marker(t); m["requestId"] != tryRequest || m["artifactSHA256"] != strings.Repeat("b", 64) || m["manifestSHA256"] != strings.Repeat("a", 64) {
		t.Fatalf("the try's marker %v", m)
	}
	if len(b.schemas) != 1 || !strings.HasPrefix(b.schemas[0], "cp ") || !strings.Contains(b.schemas[0], tryRequest) {
		t.Fatalf("schema steps %v", b.schemas)
	}
	if i := b.incus.Instance(corepart.Control); i.Config[corepart.KeyTryMarker] != releaseMarker {
		t.Fatalf("the kept marker %q", i.Config[corepart.KeyTryMarker])
	}

	tried, err := b.runner.Undo(ctx, "control")
	if err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, releaseDigest, false)
		if b.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s-previous is left", name)
		}
	}
	if m := b.marker(t); m["requestId"] != "install-abc" {
		t.Fatalf("the marker after undo %v", m)
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the tried image is left")
	}
	if b.release != 0 {
		t.Fatal("a pending try's undo loaded the release's image")
	}
	if tried, err := b.runner.Undo(ctx, "control"); err != nil || tried {
		t.Fatalf("a second undo = %v, %v", tried, err)
	}
}

// Another image tried over a pending try replaces the tried one: the release's container stays the one kept, the
// first tried image goes, and the marker kept is still the release's.
func TestTryAgainKeepsTheRelease(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Try(ctx, "ui", "/tmp/other.tar", otherDigest, false); err != nil {
		t.Fatal(err)
	}
	b.runs(t, corepart.UI, otherDigest, true)
	if previous := b.incus.Instance(corepart.UI + corepart.PreviousSuffix); previous == nil || previous.Config[corepart.KeyImage] != uiDigest {
		t.Fatalf("kept %+v", previous)
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the first tried image is left")
	}
	// The same image again changes nothing.
	calls := len(b.incus.Calls)
	if err := b.runner.Try(ctx, "ui", "/tmp/other.tar", otherDigest, false); err != nil {
		t.Fatal(err)
	}
	if len(b.incus.Calls) != calls {
		t.Fatalf("the same image again changed: %v", b.incus.Calls[calls:])
	}
	if _, err := b.runner.Undo(ctx, "ui"); err != nil {
		t.Fatal(err)
	}
	b.runs(t, corepart.UI, uiDigest, false)
	// The dashboard has no marker of its own here: none is written.
	if _, err := os.Stat(corepart.MarkerPath(corepart.UI)); !os.IsNotExist(err) {
		t.Fatalf("a dashboard marker appeared: %v", err)
	}
}

// A tried image that does not answer is rolled back by itself: both containers the release's again, the marker
// back, the tried image gone.
func TestFailedTryRollsBack(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	b.ready[corepart.Identity] = errors.New("YouEye ID did not answer")
	err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false)
	if err == nil || !strings.Contains(err.Error(), "did not answer") || !strings.Contains(err.Error(), "rolled back") {
		t.Fatalf("try = %v", err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, releaseDigest, false)
		if b.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s-previous is left", name)
		}
	}
	if m := b.marker(t); m["requestId"] != "install-abc" {
		t.Fatalf("the marker after the roll back %v", m)
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the tried image is left")
	}
}

// A failed schema step rolls back too.
func TestFailedSchemaRollsBack(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	b.runner.Schema = func(context.Context, string) error { return errors.New("the cp schema step ended unknown") }
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err == nil || !strings.Contains(err.Error(), "schema step") {
		t.Fatalf("try = %v", err)
	}
	b.runs(t, corepart.Control, releaseDigest, false)
	b.runs(t, corepart.Identity, releaseDigest, false)
}

// A file that is not the image --expect names, an unfinished System update and an update's own replacement refuse
// before anything changes.
func TestRefusalsChangeNothing(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", otherDigest, false); err == nil {
		t.Fatal("a wrong --expect was taken")
	}
	b.idle = errors.New("a System update is unfinished")
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err == nil || !strings.Contains(err.Error(), "unfinished") {
		t.Fatalf("try during an update = %v", err)
	}
	if _, err := b.runner.Undo(ctx, "control"); err == nil {
		t.Fatal("undo during an update")
	}
	b.idle = nil
	// An update's replacement waiting for its commit.
	b.incus.AddImage("fp-other")
	if err := b.runner.Parts.Replace(ctx, spec(corepart.UI, images["other.tar"])); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, false); err == nil || !strings.Contains(err.Error(), "not committed") {
		t.Fatalf("try over an update's replacement = %v", err)
	}
	if err := b.runner.Try(ctx, "web", "/tmp/try.tar", tryDigest, false); err == nil {
		t.Fatal("an unknown part was taken")
	}
	b.runs(t, corepart.Control, releaseDigest, false)
	b.runs(t, corepart.Identity, releaseDigest, false)
	if m := b.marker(t); m["requestId"] != "install-abc" {
		t.Fatalf("the marker changed %v", m)
	}
	if len(b.schemas) != 0 {
		t.Fatalf("schema steps ran: %v", b.schemas)
	}
}

// A kept try has no release container left: --undo makes the part from the release's image again.
func TestKeptTryUndoMakesTheRelease(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, true); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, tryDigest, true)
		if b.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s-previous is left after --keep", name)
		}
	}
	if _, ok := b.incus.Images["fp-release"]; ok {
		t.Fatal("the release's image stays after --keep")
	}
	// Another try over a kept one, then undo: through both tries back to the release.
	if err := b.runner.Try(ctx, "control", "/tmp/other.tar", otherDigest, false); err != nil {
		t.Fatal(err)
	}
	if tried, err := b.runner.Undo(ctx, "control"); err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, releaseDigest, false)
		if b.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s-previous is left", name)
		}
	}
	if b.release != 1 {
		t.Fatalf("the release's image was loaded %d times", b.release)
	}
	if m := b.marker(t); m["requestId"] != "install-abc" {
		t.Fatalf("the marker after undo %v", m)
	}
	for _, fp := range []string{"fp-try", "fp-other"} {
		if _, ok := b.incus.Images[fp]; ok {
			t.Fatalf("%s is left", fp)
		}
	}
}

// --keep alone commits a pending try; with nothing tried it refuses.
func TestKeepAlone(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	t.Cleanup(func() {
		if b.held != 0 {
			t.Errorf("admission held %d times after the test", b.held)
		}
	})
	if err := b.runner.Keep(ctx, "ui"); err == nil || !strings.Contains(err.Error(), "no tried image") {
		t.Fatalf("keep with nothing tried = %v", err)
	}
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Keep(ctx, "ui"); err != nil {
		t.Fatal(err)
	}
	if b.incus.Instance(corepart.UI+corepart.PreviousSuffix) != nil {
		t.Fatal("the release's dashboard is left")
	}
	b.runs(t, corepart.UI, tryDigest, true)
}

// A try that fails over an earlier pending try gives the release's container back (the earlier try was undone
// first), and both tried images go.
func TestFailedTryOverATry(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	b.ready[corepart.Control] = errors.New("the Control Panel did not answer")
	if err := b.runner.Try(ctx, "control", "/tmp/other.tar", otherDigest, false); err == nil || !strings.Contains(err.Error(), "rolled back") {
		t.Fatalf("try = %v", err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, releaseDigest, false)
		if b.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s-previous is left", name)
		}
	}
	if m := b.marker(t); m["requestId"] != "install-abc" {
		t.Fatalf("the marker after the roll back %v", m)
	}
	for _, fp := range []string{"fp-try", "fp-other"} {
		if _, ok := b.incus.Images[fp]; ok {
			t.Fatalf("%s is left", fp)
		}
	}
}

// The same image tried again after its container stopped: the earlier try is undone (its image goes with it) and
// the image is loaded again, so the new try runs.
func TestSameImageAgainAfterAStop(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Parts.Stop(ctx, corepart.UI); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	b.runs(t, corepart.UI, tryDigest, true)
	if _, ok := b.incus.Images["fp-try"]; !ok {
		t.Fatal("the tried image is gone while it runs")
	}
	if previous := b.incus.Instance(corepart.UI + corepart.PreviousSuffix); previous == nil || previous.Config[corepart.KeyImage] != uiDigest {
		t.Fatalf("kept %+v", previous)
	}
}

// A refusal after the image was loaded leaves no image behind.
func TestRefusalAfterLoadPrunesTheImage(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if _, err := corepart.WriteFile(corepart.MarkerPath(corepart.Control), []byte("{not json")); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err == nil {
		t.Fatal("an unreadable marker was taken")
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the loaded image is left")
	}
	b.runs(t, corepart.Control, releaseDigest, false)
}

// An undo that fails midway starts the part's containers again, whatever they run.
func TestFailedUndoStartsTheParts(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	// The Control Panel's release container does not answer once it is back: YouEye ID, next in line, still starts.
	b.runner.Ready = func(_ context.Context, name string) error {
		if name == corepart.Control {
			return errors.New("the Control Panel did not answer")
		}
		return nil
	}
	if _, err := b.runner.Undo(ctx, "control"); err == nil || !strings.Contains(err.Error(), "did not answer") {
		t.Fatalf("undo = %v", err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, releaseDigest, false)
	}
}

// A try's admission is held for the whole command and refused while the platform is held.
func TestAdmissionHeldThroughout(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	seen := 0
	b.runner.Schema = func(context.Context, string) error {
		seen = b.held
		return nil
	}
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, true); err != nil {
		t.Fatal(err)
	}
	if seen != 1 {
		t.Fatalf("admission held %d times during the schema step", seen)
	}
	b.idle = errors.New("a System update is unfinished")
	if err := b.runner.Keep(ctx, "control"); err == nil {
		t.Fatal("keep during an update")
	}
}

// An --undo of a kept try whose release container cannot be made gives the kept try its name back, running.
func TestFailedUndoOfAKeptTryKeepsTheTry(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, true); err != nil {
		t.Fatal(err)
	}
	b.runner.Release = func(context.Context, string) (corepart.Image, error) {
		return corepart.Image{Fingerprint: "fp-gone", Digest: uiDigest}, nil
	}
	if _, err := b.runner.Undo(ctx, "ui"); err == nil {
		t.Fatal("undo without the release's image")
	}
	b.runs(t, corepart.UI, tryDigest, true)
	if b.incus.Instance(corepart.UI+corepart.PreviousSuffix) != nil {
		t.Fatal("the kept try stays as -previous")
	}
	// Once the release's image is there, --undo finishes it.
	b.runner.Release = func(context.Context, string) (corepart.Image, error) {
		b.incus.AddImage("fp-ui-release")
		return images["ui.tar"], nil
	}
	if tried, err := b.runner.Undo(ctx, "ui"); err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	b.runs(t, corepart.UI, uiDigest, false)
}

// A System update over a pending try: it committed the release's -previous and made the part from the release, the
// tried container kept as -previous. The next command removes that leftover instead of refusing, and runs.
func TestUpdateOverATryLeavesNothingInTheWay(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		if err := b.runner.Parts.Commit(ctx, name); err != nil {
			t.Fatal(err)
		}
		b.incus.AddImage("fp-release")
		if err := b.runner.Parts.Replace(ctx, spec(name, images["release.tar"])); err != nil {
			t.Fatal(err)
		}
		if err := b.runner.Parts.Start(ctx, name); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := corepart.WriteFile(corepart.MarkerPath(corepart.Control), []byte(releaseMarker)); err != nil {
		t.Fatal(err)
	}
	if tried, err := b.runner.Undo(ctx, "control"); err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		b.runs(t, name, releaseDigest, false)
		if b.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s-previous is left", name)
		}
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the tried image an update left is still there")
	}
	if err := b.runner.Try(ctx, "control", "/tmp/other.tar", otherDigest, false); err != nil {
		t.Fatal(err)
	}
	b.runs(t, corepart.Control, otherDigest, true)
}

// A try cut short while its container was being made: the part is missing, the release's is -previous and the folder
// holds the try's marker. --undo gives the release's container its name back with its marker.
func TestUndoAfterATryCutShort(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if _, err := corepart.WriteFile(corepart.MarkerBackupPath(corepart.Control), []byte(releaseMarker)); err != nil {
		t.Fatal(err)
	}
	tryMarker, err := tryMarker(releaseMarker, "cp", images["try.tar"], tryAt)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := corepart.WriteFile(corepart.MarkerPath(corepart.Control), tryMarker); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Parts.Stop(ctx, corepart.Control); err != nil {
		t.Fatal(err)
	}
	if err := b.incus.Do(ctx, "POST", "/1.0/instances/"+corepart.Control, map[string]string{"name": corepart.Control + corepart.PreviousSuffix}); err != nil {
		t.Fatal(err)
	}
	b.incus.AddImage("fp-try")
	if _, err := corepart.WriteFile(corepart.TryImagePath(), []byte("fp-try")); err != nil {
		t.Fatal(err)
	}
	// A container that can't be read keeps the image (and its name, for the next command), not the mend.
	b.incus.Instances["app-broken"] = &coreparttest.Instance{Name: "app-broken", Status: "Error"}
	tried, err := b.runner.Undo(ctx, "control")
	if err != nil || !tried {
		t.Fatalf("undo beside an unreadable container = %v, %v", tried, err)
	}
	if _, err := os.Stat(corepart.TryImagePath()); err != nil {
		t.Fatalf("the kept image's name went: %v", err)
	}
	if _, ok := b.incus.Images["fp-try"]; !ok {
		t.Fatal("an image that could not be checked went")
	}
	delete(b.incus.Instances, "app-broken")
	if _, err := b.runner.Undo(ctx, "control"); err != nil {
		t.Fatal(err)
	}
	b.runs(t, corepart.Control, releaseDigest, false)
	b.runs(t, corepart.Identity, releaseDigest, false)
	if b.incus.Instance(corepart.Control+corepart.PreviousSuffix) != nil {
		t.Fatal("-previous is left")
	}
	if m := b.marker(t); m["requestId"] != "install-abc" {
		t.Fatalf("the marker after the mend %v", m)
	}
	if _, err := os.Stat(corepart.MarkerBackupPath(corepart.Control)); !os.IsNotExist(err) {
		t.Fatalf("the marker backup is left: %v", err)
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the image the cut-short try loaded is left")
	}
	if _, err := os.Stat(corepart.TryImagePath()); !os.IsNotExist(err) {
		t.Fatalf("the try's image name is left: %v", err)
	}
	// A part missing with nothing kept still refuses.
	if err := b.runner.Parts.Stop(ctx, corepart.UI); err != nil {
		t.Fatal(err)
	}
	if err := b.incus.Do(ctx, "DELETE", "/1.0/instances/"+corepart.UI, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := b.runner.Undo(ctx, "ui"); err == nil || !strings.Contains(err.Error(), "set the box up") {
		t.Fatalf("undo of a missing dashboard = %v", err)
	}
}

// Another part's keeper may commit its own replacement while a try is between loading its image and making a
// container from it: the image the try named stays. One that went before it was named is loaded again.
func TestATryKeepsItsImageBesideAnotherPartsCommit(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	b.incus.AddImage("fp-try")
	if err := b.runner.Parts.Create(ctx, spec(corepart.AgentServer, images["try.tar"])); err != nil {
		t.Fatal(err)
	}
	specOf := b.runner.Spec
	committed := false
	b.runner.Spec = func(ctx context.Context, name string, image corepart.Image) (corepart.Spec, error) {
		if !committed {
			committed = true
			if err := b.runner.Parts.Replace(ctx, spec(corepart.AgentServer, images["release.tar"])); err != nil {
				t.Fatal(err)
			}
			if err := b.runner.Parts.Commit(ctx, corepart.AgentServer); err != nil {
				t.Fatal(err)
			}
			if _, ok := b.incus.Images["fp-try"]; !ok {
				t.Fatal("another part's commit removed the image a try is about to use")
			}
		}
		return specOf(ctx, name, image)
	}
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	b.runs(t, corepart.Control, tryDigest, true)

	b = newBox(t)
	load, loads := b.runner.Load, 0
	b.runner.Load = func(ctx context.Context, file, expect string) (corepart.Image, error) {
		image, err := load(ctx, file, expect)
		if loads++; loads == 1 {
			delete(b.incus.Images, image.Fingerprint)
		}
		return image, err
	}
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	if _, ok := b.incus.Images["fp-try"]; !ok || loads != 2 {
		t.Fatalf("loads = %d, the image held = %v", loads, ok)
	}
}

// A try that cannot tell whether Incus still holds its image refuses, and leaves no loaded image nothing names.
func TestATryThatCannotCheckItsImageLeavesNone(t *testing.T) {
	b := newBox(t)
	unreadable := errors.New("the image could not be read")
	b.runner.Parts.API = &failOnce{API: b.runner.Parts.API, path: "/1.0/images/fp-try", err: unreadable}
	if err := b.runner.Try(context.Background(), "control", "/tmp/try.tar", tryDigest, false); !errors.Is(err, unreadable) {
		t.Fatalf("try = %v", err)
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the loaded image is left")
	}
	if _, err := os.Stat(corepart.TryImagePath()); !os.IsNotExist(err) {
		t.Fatalf("the image name is left: %v", err)
	}
	b.runs(t, corepart.Control, releaseDigest, false)
}

// failOnce fails the first read of a path.
type failOnce struct {
	corepart.API
	path string
	err  error
}

func (f *failOnce) Get(ctx context.Context, path string, out any) (bool, error) {
	if path == f.path && f.err != nil {
		err := f.err
		f.err = nil
		return false, err
	}
	return f.API.Get(ctx, path, out)
}

// A successful or failed try leaves no marker backup behind.
func TestTryLeavesNoMarkerBackup(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(corepart.MarkerBackupPath(corepart.Control)); !os.IsNotExist(err) {
		t.Fatalf("a try left the marker backup: %v", err)
	}
	b.ready[corepart.Control] = errors.New("the Control Panel did not answer")
	if err := b.runner.Try(ctx, "control", "/tmp/other.tar", otherDigest, false); err == nil {
		t.Fatal("a failing try was taken")
	}
	if _, err := os.Stat(corepart.MarkerBackupPath(corepart.Control)); !os.IsNotExist(err) {
		t.Fatalf("a failed try left the marker backup: %v", err)
	}
	if _, err := os.Stat(corepart.TryImagePath()); !os.IsNotExist(err) {
		t.Fatalf("a failed try left its image name: %v", err)
	}
	// The image of a running try stays when a later command finds its name (a container uses it).
	delete(b.ready, corepart.Control)
	if err := b.runner.Try(ctx, "control", "/tmp/try.tar", tryDigest, false); err != nil {
		t.Fatal(err)
	}
	if _, err := corepart.WriteFile(corepart.TryImagePath(), []byte("fp-try")); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Keep(ctx, "control"); err != nil {
		t.Fatal(err)
	}
	if _, ok := b.incus.Images["fp-try"]; !ok {
		t.Fatal("the image a tried container uses was removed")
	}
}

// A try cut short while it stopped the release's container (or held it, or after giving a pending try's back
// stopped) leaves no -previous: --undo starts it again, released.
func TestUndoStartsAPartATryLeftStopped(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Parts.Stop(ctx, corepart.Control); err != nil {
		t.Fatal(err)
	}
	if err := b.runner.Parts.Stop(ctx, corepart.Identity); err != nil {
		t.Fatal(err)
	}
	if tried, err := b.runner.Undo(ctx, "control"); err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	b.runs(t, corepart.Control, releaseDigest, false)
	b.runs(t, corepart.Identity, releaseDigest, false)
	// Held: its autostart kept aside, though it runs.
	b.incus.Instances[corepart.UI].Config["user.youeye.core.autostart"] = "true"
	b.incus.Instances[corepart.UI].Config["boot.autostart"] = "false"
	if !corepart.Held(corepart.Instance{Config: b.incus.Instance(corepart.UI).Config}) {
		t.Fatal("the fixture's dashboard is not held")
	}
	if tried, err := b.runner.Undo(ctx, "ui"); err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	i := b.incus.Instance(corepart.UI)
	if corepart.Held(corepart.Instance{Config: i.Config}) || i.Config["boot.autostart"] != "true" {
		t.Fatalf("the dashboard is still held: %v", i.Config)
	}
	b.runs(t, corepart.UI, uiDigest, false)
	// A running, released part is nothing to mend.
	if tried, err := b.runner.Undo(ctx, "ui"); err != nil || tried {
		t.Fatalf("a second undo = %v, %v", tried, err)
	}
}

// A marker backup a cut-short try left is written back only over the try's own marker: a release's written since
// (an update, a deploy) stays.
func TestStaleMarkerBackupLeavesANewerMarker(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if _, err := corepart.WriteFile(corepart.MarkerBackupPath(corepart.Control), []byte(releaseMarker)); err != nil {
		t.Fatal(err)
	}
	newer := strings.Replace(releaseMarker, "install-abc", "update-def", 1)
	if _, err := corepart.WriteFile(corepart.MarkerPath(corepart.Control), []byte(newer)); err != nil {
		t.Fatal(err)
	}
	if _, err := b.runner.Undo(ctx, "control"); err != nil {
		t.Fatal(err)
	}
	if m := b.marker(t); m["requestId"] != "update-def" {
		t.Fatalf("a stale backup overwrote the marker: %v", m)
	}
	if _, err := os.Stat(corepart.MarkerBackupPath(corepart.Control)); !os.IsNotExist(err) {
		t.Fatalf("the stale backup is left: %v", err)
	}
}

// An --undo of a kept try cut short once the release's container was made but before it started: the release's is
// there stopped beside the kept try. The next --undo removes the try and starts the release's, in one go.
func TestUndoOfAKeptTryCutShortAfterTheCreate(t *testing.T) {
	ctx := context.Background()
	b := newBox(t)
	if err := b.runner.Try(ctx, "ui", "/tmp/try.tar", tryDigest, true); err != nil {
		t.Fatal(err)
	}
	b.incus.AddImage("fp-ui-release")
	if err := b.runner.Parts.Stop(ctx, corepart.UI); err != nil {
		t.Fatal(err)
	}
	b.incus.Fail["PUT /1.0/instances/"+corepart.UI+"/state"] = errors.New("cut short")
	if err := b.runner.Parts.Replace(ctx, spec(corepart.UI, images["ui.tar"])); err == nil {
		t.Fatal("the cut was not taken")
	}
	if i := b.incus.Instance(corepart.UI); i == nil || i.Status != "Stopped" || corepart.IsTry(corepart.Instance{Config: i.Config}) {
		t.Fatalf("the fixture's dashboard %+v", i)
	}
	if i := b.incus.Instance(corepart.UI + corepart.PreviousSuffix); i == nil || !corepart.IsTry(corepart.Instance{Config: i.Config}) {
		t.Fatalf("the fixture's kept try %+v", i)
	}
	if tried, err := b.runner.Undo(ctx, "ui"); err != nil || !tried {
		t.Fatalf("undo = %v, %v", tried, err)
	}
	b.runs(t, corepart.UI, uiDigest, false)
	if b.incus.Instance(corepart.UI+corepart.PreviousSuffix) != nil {
		t.Fatal("the kept try is left")
	}
	if _, ok := b.incus.Images["fp-try"]; ok {
		t.Fatal("the tried image is left")
	}
	if tried, err := b.runner.Undo(ctx, "ui"); err != nil || tried {
		t.Fatalf("a second undo = %v, %v", tried, err)
	}
}
