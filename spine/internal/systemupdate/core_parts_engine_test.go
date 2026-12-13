package systemupdate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
)

var (
	oldCPDigest  = "sha256:" + strings.Repeat("a", 64)
	oldUIDigest  = "sha256:" + strings.Repeat("b", 64)
	newCPDigest  = "sha256:" + strings.Repeat("c", 64)
	corePartIPs  = map[string]string{corepart.Control: "10.9.0.12", corepart.Identity: "10.9.0.18", corepart.UI: "10.9.0.11"}
	corePartSpec = func(name string, image corepart.Image) corepart.Spec {
		return corepart.Spec{Name: name, Fingerprint: image.Fingerprint, Digest: image.Digest, IP: corePartIPs[name], Command: "/opt/app/.youeye-runtime/node /opt/app/server.js"}
	}
)

type corePartsWorld struct {
	m       CoreManager
	j       CoreJournal
	runtime NativeCoreRuntime
	incus   *coreparttest.API
	loads   int
	ready   error
}

// corePartsFixture is a box on the previous release (the Control Panel and YouEye ID from one image, the dashboard
// from another, their release files in their folders) and a request that changes the Control Panel's release file.
func corePartsFixture(t *testing.T) *corePartsWorld {
	t.Helper()
	useCoreFolders(t)
	m, _, target := coreJournalFixture(t)
	file := []byte("the Control Panel's OCI image archive")
	sum := sha256.Sum256(file)
	cache := CoreArtifactCache{Root: t.TempDir()}
	for i := range target.Members {
		if target.Members[i].Role == "cp" {
			target.Members[i].Artifact.SHA256 = hex.EncodeToString(sum[:])
			target.Members[i].Artifact.SizeBytes = int64(len(file))
			path, _ := cache.Path(target.Members[i].Artifact)
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, file, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	w := &corePartsWorld{m: m, j: prepareCoreFixture(t, m, target), incus: coreparttest.New()}
	ctx := context.Background()
	w.incus.AddImage("fp-old-cp")
	w.incus.AddImage("fp-old-ui")
	parts := w.incus.Parts()
	for name, image := range map[string]corepart.Image{corepart.Control: {Fingerprint: "fp-old-cp", Digest: oldCPDigest},
		corepart.Identity: {Fingerprint: "fp-old-cp", Digest: oldCPDigest}, corepart.UI: {Fingerprint: "fp-old-ui", Digest: oldUIDigest}} {
		if err := parts.Create(ctx, corePartSpec(name, image)); err != nil {
			t.Fatal(err)
		}
	}
	previous, _, err := m.Selection(w.j.Previous.ManifestSHA256)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := corepart.WriteFile(coreSelectionPath(), previous.Raw); err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"cp", "ui"} {
		member, _ := coreServiceMember(w.j.Previous.Release, role)
		if err := writeCoreMarker(coreComponentMarker{Schema: "youeye.core-component.v1", Role: role, RequestID: "install-1",
			ManifestSHA256: w.j.Previous.ManifestSHA256, ArtifactSHA256: member.Artifact.SHA256}); err != nil {
			t.Fatal(err)
		}
	}
	data := t.TempDir()
	checkpoint := NativeCoreCheckpoint{Root: m.Root, DataRoot: data, Parts: parts}
	w.runtime = NativeCoreRuntime{Root: m.Root, Cache: cache, Checkpoint: checkpoint,
		Services: NativeCoreServices{Checkpoint: checkpoint},
		Parts: CoreParts{Parts: parts,
			Load: func(_ context.Context, path string) (corepart.Image, error) {
				w.loads++
				if raw, err := os.ReadFile(path); err != nil || string(raw) != string(file) {
					return corepart.Image{}, errors.New("not the release file")
				}
				w.incus.AddImage("fp-new-cp")
				return corepart.Image{Fingerprint: "fp-new-cp", Digest: newCPDigest}, nil
			},
			Spec: func(_ context.Context, name string, image corepart.Image) (corepart.Spec, error) {
				return corePartSpec(name, image), nil
			},
			IdentityReady: func(context.Context) error { return w.ready },
		},
		IdentityReadyTimeout: 1,
	}
	w.incus.Calls = nil
	return w
}

// quiesce stops the parts as the checkpoint does.
func (w *corePartsWorld) quiesce(t *testing.T) {
	t.Helper()
	for _, name := range coreParts {
		if err := w.incus.Parts().Stop(context.Background(), name); err != nil {
			t.Fatal(err)
		}
	}
}

func (w *corePartsWorld) apply(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	if _, err := w.runtime.loadCoreImages(ctx, w.j); err != nil {
		t.Fatal(err)
	}
	w.quiesce(t)
	for _, role := range []string{"cp", "ui"} {
		if err := w.runtime.applyCorePart(ctx, w.j, role); err != nil {
			t.Fatal(role, err)
		}
	}
}

func (w *corePartsWorld) digest(t *testing.T, name string) string {
	t.Helper()
	i := w.incus.Instance(name)
	if i == nil {
		t.Fatalf("%s is missing; containers %v", name, w.incus.Names())
	}
	return i.Config[corepart.KeyImage]
}

func TestVerifyMembersLoadsTheChangedImageBeforeAnythingStops(t *testing.T) {
	w := corePartsFixture(t)
	ctx := context.Background()
	record, err := w.runtime.loadCoreImages(ctx, w.j)
	if err != nil {
		t.Fatal(err)
	}
	if record.Images["cp"].Digest != newCPDigest || len(record.Images) != 1 {
		t.Fatalf("loaded %v: only the changed Control Panel's image", record.Images)
	}
	if record.Running[corepart.Control] != oldCPDigest || record.Running[corepart.Identity] != oldCPDigest || record.Running[corepart.UI] != oldUIDigest {
		t.Fatalf("running %v", record.Running)
	}
	if len(record.Files) != 3 {
		t.Fatalf("release files kept %d, want the selection and both markers", len(record.Files))
	}
	member, _ := coreServiceMember(w.j.Target, "cp")
	if digest, err := corepart.ArtifactDigest(member.Artifact.SHA256); err != nil || digest != newCPDigest {
		t.Fatalf("the release file's image is not recorded: %q %v", digest, err)
	}
	for _, call := range w.incus.Calls {
		if strings.HasSuffix(call, "/state") {
			t.Fatalf("verify-members stopped or started a part: %v", w.incus.Calls)
		}
	}
	// Again (a lost acknowledgement): the record stands, nothing is loaded twice.
	if _, err := w.runtime.loadCoreImages(ctx, w.j); err != nil || w.loads != 1 {
		t.Fatalf("second verify-members: %v, %d loads", err, w.loads)
	}
}

func TestVerifyMembersRefusesAFileThatIsNoImage(t *testing.T) {
	w := corePartsFixture(t)
	w.runtime.Parts.Load = func(context.Context, string) (corepart.Image, error) {
		return corepart.Image{}, errors.New("not an OCI image archive")
	}
	if _, err := w.runtime.loadCoreImages(context.Background(), w.j); err == nil || !strings.Contains(err.Error(), "OCI") {
		t.Fatalf("loadCoreImages = %v", err)
	}
	if _, err := readCoreImageRecord(w.m.Root, w.j); err == nil {
		t.Fatal("a refused verify-members left a record")
	}
	for _, name := range coreParts {
		if i := w.incus.Instance(name); i == nil || i.Status != "Running" {
			t.Fatalf("%s after the refusal: %+v", name, i)
		}
	}
}

func TestApplyKeepsThePreviousContainersAndRecoveryGivesThemBack(t *testing.T) {
	w := corePartsFixture(t)
	ctx := context.Background()
	w.apply(t)
	if w.digest(t, corepart.Control) != newCPDigest || w.digest(t, corepart.Control+corepart.PreviousSuffix) != oldCPDigest {
		t.Fatalf("apply-cp: %v", w.incus.Names())
	}
	if held := w.incus.Instance(corepart.Control + corepart.PreviousSuffix); held.Status != "Stopped" || held.Devices["eth0"]["ipv4.address"] != "" || held.Config["boot.autostart"] != "false" {
		t.Fatalf("the previous Control Panel is not held: %+v", held)
	}
	if ui := w.incus.Instance(corepart.UI); ui.Status != "Running" || ui.Config[corepart.KeyImage] != oldUIDigest || w.incus.Instance(corepart.UI+corepart.PreviousSuffix) != nil {
		t.Fatalf("the unchanged dashboard was replaced or not started: %+v", ui)
	}
	if marker, err := readCoreMarker("cp"); err != nil || marker.RequestID != w.j.RequestID {
		t.Fatalf("cp marker %+v %v", marker, err)
	}
	if raw, _ := os.ReadFile(coreSelectionPath()); string(raw) == string(mustSelection(t, w.m, w.j.Previous.ManifestSHA256)) {
		t.Fatal("apply-cp left the previous selection")
	}
	// YouEye ID never answers: the step fails and keeps the old one.
	w.ready = errors.New("no signing keys")
	if err := w.runtime.applyIdentity(ctx, w.j); err == nil {
		t.Fatal("a YouEye ID that never answered passed")
	}
	if w.digest(t, corepart.Identity) != newCPDigest || w.incus.Instance(corepart.Identity+corepart.PreviousSuffix) == nil {
		t.Fatalf("apply-cp's YouEye ID: %v", w.incus.Names())
	}
	// Applied again after an interruption, apply-cp finishes what is there without a second replacement.
	if err := w.runtime.applyCorePart(ctx, w.j, "cp"); err != nil {
		t.Fatal(err)
	}

	// The recovery fence: every replaced part gets its old container back, stopped.
	if err := w.runtime.Checkpoint.restoreCoreParts(ctx); err != nil {
		t.Fatal(err)
	}
	if names := strings.Join(w.incus.Names(), ","); names != "youeye-control,youeye-id,youeye-ui" {
		t.Fatalf("containers after the fence: %s", names)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		i := w.incus.Instance(name)
		if i.Config[corepart.KeyImage] != oldCPDigest || i.Status != "Stopped" || i.Devices["eth0"]["ipv4.address"] != corePartIPs[name] || i.Config["boot.autostart"] != "true" {
			t.Fatalf("%s after the fence: %+v", name, i)
		}
	}
	// recovery-health: the release files as they were, every part running its old image, YouEye ID answering.
	w.ready = nil
	if _, err := w.runtime.recoverCoreParts(ctx, w.j); err != nil {
		t.Fatal(err)
	}
	for _, name := range coreParts {
		if i := w.incus.Instance(name); i.Status != "Running" {
			t.Fatalf("%s after recovery: %+v", name, i)
		}
	}
	if raw, _ := os.ReadFile(coreSelectionPath()); string(raw) != string(mustSelection(t, w.m, w.j.Previous.ManifestSHA256)) {
		t.Fatal("recovery did not write the previous selection back")
	}
	if marker, err := readCoreMarker("cp"); err != nil || marker.RequestID != "install-1" {
		t.Fatalf("cp marker after recovery %+v %v", marker, err)
	}
	// A recovery cut short and run again (the other slot's recovery included) changes nothing.
	if err := w.runtime.Checkpoint.restoreCoreParts(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := w.runtime.recoverCoreParts(ctx, w.j); err != nil {
		t.Fatal(err)
	}
}

func TestRecoveryRefusesAPartThatDoesNotRunItsOldImage(t *testing.T) {
	w := corePartsFixture(t)
	ctx := context.Background()
	w.apply(t)
	// The held Control Panel is gone (removed by hand): recovery cannot give the old one back.
	if err := w.incus.Do(ctx, "DELETE", "/1.0/instances/"+corepart.Control+corepart.PreviousSuffix, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := w.runtime.recoverCoreParts(ctx, w.j); err == nil || !strings.Contains(err.Error(), "does not run the image it ran before") {
		t.Fatalf("recoverCoreParts = %v", err)
	}
}

func TestAFinishedUpdateRemovesThePreviousContainersAndTheirImage(t *testing.T) {
	w := corePartsFixture(t)
	ctx := context.Background()
	w.apply(t)
	if err := w.runtime.applyIdentity(ctx, w.j); err != nil {
		t.Fatal(err)
	}
	// While the request is unfinished nothing is removed.
	var out CorePruneResult
	w.runtime.commitCoreParts(ctx, &out)
	if len(out.Pruned) != 0 || w.incus.Instance(corepart.Control+corepart.PreviousSuffix) == nil {
		t.Fatalf("an unfinished request was committed: %+v", out)
	}
	w.j.Phase = "committed"
	for i := range w.j.Steps {
		w.j.Steps[i].State, w.j.Steps[i].Evidence = "succeeded", "fixture"
	}
	if err := w.m.saveCore(&w.j); err != nil {
		t.Fatal(err)
	}
	if !w.runtime.Services.coreNoUnfinishedRequest() {
		j, err := w.m.Read()
		t.Fatalf("still unfinished: %s %v", j.Phase, err)
	}
	w.runtime.commitCoreParts(ctx, &out)
	if names := strings.Join(w.incus.Names(), ","); names != "youeye-control,youeye-id,youeye-ui" || len(out.Pruned) != 2 || len(out.Left) != 0 {
		t.Fatalf("after the commit: %s, %+v", names, out)
	}
	if _, kept := w.incus.Images["fp-old-cp"]; kept {
		t.Fatal("the old Control Panel image stayed")
	}
	if _, kept := w.incus.Images["fp-old-ui"]; !kept {
		t.Fatal("the dashboard's image in use was removed")
	}
}

// The daily prune leaves a tried part's kept container (`youeye core try`), and one whose container is missing.
func TestTheFinishedUpdatePruneLeavesATry(t *testing.T) {
	oldLock := corepart.TryLockPath
	corepart.TryLockPath = filepath.Join(t.TempDir(), "core-try.lock")
	t.Cleanup(func() { corepart.TryLockPath = oldLock })
	w := corePartsFixture(t)
	ctx := context.Background()
	w.apply(t)
	if err := w.runtime.applyIdentity(ctx, w.j); err != nil {
		t.Fatal(err)
	}
	w.j.Phase = "committed"
	for i := range w.j.Steps {
		w.j.Steps[i].State, w.j.Steps[i].Evidence = "succeeded", "fixture"
	}
	if err := w.m.saveCore(&w.j); err != nil {
		t.Fatal(err)
	}
	w.incus.Instances[corepart.Control].Config[corepart.KeyTry] = "true"
	if err := w.incus.Do(ctx, "PUT", "/1.0/instances/"+corepart.Identity+"/state", map[string]any{"action": "stop"}); err != nil {
		t.Fatal(err)
	}
	if err := w.incus.Do(ctx, "DELETE", "/1.0/instances/"+corepart.Identity, nil); err != nil {
		t.Fatal(err)
	}
	var out CorePruneResult
	w.runtime.commitCoreParts(ctx, &out)
	if len(out.Pruned) != 0 || len(out.Left) != 0 {
		t.Fatalf("committed %q, left %q", out.Pruned, out.Left)
	}
	for _, name := range []string{corepart.Control, corepart.Identity} {
		if w.incus.Instance(name+corepart.PreviousSuffix) == nil {
			t.Fatalf("%s%s was removed", name, corepart.PreviousSuffix)
		}
	}
	// The kept container is a try: an --undo of a kept try under way (the try holds its lock) keeps it; with no try
	// running it is what a System update left over a try, and goes.
	delete(w.incus.Instances[corepart.Control].Config, corepart.KeyTry)
	w.incus.Instances[corepart.Control+corepart.PreviousSuffix].Config[corepart.KeyTry] = "true"
	unlock, err := corepart.LockTry()
	if err != nil {
		t.Fatal(err)
	}
	w.runtime.commitCoreParts(ctx, &out)
	if len(out.Pruned) != 0 || w.incus.Instance(corepart.Control+corepart.PreviousSuffix) == nil {
		t.Fatalf("a kept try was committed while a try runs: %q", out.Pruned)
	}
	unlock()
	w.runtime.commitCoreParts(ctx, &out)
	if len(out.Pruned) != 1 || w.incus.Instance(corepart.Control+corepart.PreviousSuffix) != nil {
		t.Fatalf("a tried container an update kept stays: %q", out.Pruned)
	}
	if _, err := corepart.LockTry(); err != nil {
		t.Fatalf("the prune kept the try lock: %v", err)
	}
}

// A replacement a finished update left (its commit failed) is committed by the next update's verify-members.
func TestVerifyMembersCommitsWhatAnEarlierUpdateLeft(t *testing.T) {
	w := corePartsFixture(t)
	ctx := context.Background()
	w.apply(t)
	if err := w.runtime.applyIdentity(ctx, w.j); err != nil {
		t.Fatal(err)
	}
	next := w.j
	next.RequestID = "update-2"
	// Its own checks come after the commit (here they refuse: the fixture's selection is the first request's).
	_, _ = w.runtime.loadCoreImages(ctx, next)
	for _, name := range coreParts {
		if w.incus.Instance(name+corepart.PreviousSuffix) != nil {
			t.Fatalf("%s stayed: %v", name+corepart.PreviousSuffix, w.incus.Names())
		}
	}
}

func mustSelection(t *testing.T, m CoreManager, digest string) []byte {
	t.Helper()
	s, _, err := m.Selection(digest)
	if err != nil {
		t.Fatal(err)
	}
	return s.Raw
}
