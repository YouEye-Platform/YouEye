package systemupdate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"golang.org/x/sys/unix"
)

// The core parts of a release are OCI images: the Control Panel's (role cp, which also runs YouEye ID) and the
// dashboard's (role ui). An update never changes a container in place. verify-members loads the images the
// request changes into Incus, before anything is stopped; apply-cp and apply-ui make each part's new container
// from its image beside the old one (corepart.Replace keeps the old one, stopped, as <name>-previous); a recovery
// removes the new ones and gives the old ones back their names (the recovery fence, corepart.Restore); the
// finished update removes the old ones and their images (corepart.Commit).
//
// What a part reads from the release (the Control Panel's selected release document, each part's component marker)
// is written into its host folder by the step that makes it; the update keeps the files as they were and a recovery
// writes them back.

// NativeCoreServices runs the parts' own steps: their schema, their health, the promoted selection.
type NativeCoreServices struct {
	Checkpoint NativeCoreCheckpoint
	Cache      CoreArtifactCache
	CPPort     int
	// PostgresMoveAPI replaces the Control Panel's core-postgres endpoint in tests.
	PostgresMoveAPI func(context.Context, CoreJournal, bool) (corePostgresMoveReceipt, error)
}

// CoreParts makes the core containers.
type CoreParts struct {
	Parts corepart.Parts
	// Load loads an OCI image archive (a release file whose sha256 the cache checked) into Incus.
	Load func(ctx context.Context, file string) (corepart.Image, error)
	// Spec is a core container (corepart.Control, corepart.UI or corepart.Identity) made from image, with its host
	// folder written (its env file and tokens; not the release files, which the update writes).
	Spec func(ctx context.Context, name string, image corepart.Image) (corepart.Spec, error)
	// IdentityReady waits until YouEye ID answers in its container.
	IdentityReady func(ctx context.Context) error
}

func (c CoreParts) ready() bool {
	return c.Parts.API != nil && c.Load != nil && c.Spec != nil && c.IdentityReady != nil
}

var coreContainerName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

// coreParts are the core containers in the order they are made and started.
var coreParts = []string{corepart.Control, corepart.Identity, corepart.UI}

// isCorePart is a core container the update replaces from an image.
func isCorePart(name string) bool {
	return name == corepart.Control || name == corepart.Identity || name == corepart.UI
}

// corePartRole is the release member a core container runs.
func corePartRole(name string) string {
	if name == corepart.UI {
		return "ui"
	}
	return "cp"
}

func coreServiceMember(r releasecache.CoreRelease, role string) (releasecache.CoreMember, error) {
	for _, m := range r.Members {
		if m.Role == role {
			return m, nil
		}
	}
	return releasecache.CoreMember{}, fmt.Errorf("missing core service member")
}

// coreComponentMarker is a part's core-component.json: the release and file its container runs, and the request
// that installed it (its schema step's identity).
type coreComponentMarker struct {
	Schema         string `json:"schema"`
	Role           string `json:"role"`
	RequestID      string `json:"requestId"`
	ManifestSHA256 string `json:"manifestSHA256"`
	ArtifactSHA256 string `json:"artifactSHA256"`
}

func coreMarkerPath(role string) string {
	if role == "ui" {
		return filepath.Join(corepart.UIEtc(), "core-component.json")
	}
	return filepath.Join(corepart.ControlEtc(), "core-component.json")
}

func coreSelectionPath() string {
	return filepath.Join(corepart.ControlSelection(), "core-release.json")
}

// readCoreMarker reads a part's marker from its host folder (the file its container sees).
func readCoreMarker(role string) (coreComponentMarker, error) {
	var marker coreComponentMarker
	raw, err := readCoreFolderFile(coreMarkerPath(role), 16384)
	if err != nil {
		return marker, err
	}
	if json.Unmarshal(raw, &marker) != nil || marker.Schema != "youeye.core-component.v1" || marker.Role != role || !coreRequestPattern.MatchString(marker.RequestID) || !validSHA256(marker.ManifestSHA256) || !validSHA256(marker.ArtifactSHA256) {
		return marker, fmt.Errorf("invalid core component marker")
	}
	return marker, nil
}

func readCoreFolderFile(path string, limit int64) ([]byte, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return nil, fmt.Errorf("unsafe core folder file")
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(raw)) > limit {
		return nil, fmt.Errorf("invalid core folder file")
	}
	return raw, nil
}

func writeCoreMarker(marker coreComponentMarker) error {
	raw, err := json.Marshal(marker)
	if err != nil {
		return err
	}
	_, err = corepart.WriteFile(coreMarkerPath(marker.Role), raw)
	return err
}

// coreImageRecord is what verify-members found and loaded, kept for the rest of the request.
type coreImageRecord struct {
	Schema         string `json:"schema"`
	RequestID      string `json:"request_id"`
	ManifestSHA256 string `json:"manifest_sha256"`
	// Images are the loaded images of the roles the request changes.
	Images map[string]corepart.Image `json:"images"`
	// Running is the image digest each core container was made from at verify-members.
	Running map[string]string `json:"running"`
	// Files are the parts' release files as they were (path: content); a recovery writes them back.
	Files map[string][]byte `json:"files"`
}

const coreImageRecordSchema = "youeye.core-images.v1"

func (r NativeCoreRuntime) imageRecordPath(request string) string {
	return filepath.Join(r.Root, "images", fmt.Sprintf("%x", sha256.Sum256([]byte(request)))+".json")
}

func readCoreImageRecord(root string, j CoreJournal) (coreImageRecord, error) {
	var record coreImageRecord
	raw, err := ReadCoreState(NativeCoreRuntime{Root: root}.imageRecordPath(j.RequestID), 1<<20)
	if err != nil {
		return record, err
	}
	if json.Unmarshal(raw, &record) != nil || record.Schema != coreImageRecordSchema || record.RequestID != j.RequestID || record.ManifestSHA256 != j.ManifestSHA256 {
		return record, fmt.Errorf("the request's image record is unreadable")
	}
	return record, nil
}

// coreChanged: the request replaces this role's part (its release file differs from the installed one).
func coreChanged(j CoreJournal, role string) (bool, error) {
	target, err := coreServiceMember(j.Target, role)
	if err != nil {
		return false, err
	}
	previous, err := coreServiceMember(j.Previous.Release, role)
	if err != nil {
		return false, err
	}
	return !previous.SamePayload(target), nil
}

// coreContainerImage is the image digest a container was made from ("" for one made otherwise); found is false
// when there is no such container.
func (p NativeCoreCheckpoint) coreContainerImage(ctx context.Context, name string) (string, bool, error) {
	if p.Parts.API == nil {
		return "", false, fmt.Errorf("core parts are unavailable")
	}
	return p.Parts.ImageDigest(ctx, name)
}

// loadCoreImages runs in verify-members, before anything is stopped: every image the request needs is loaded into
// Incus (a file that is no OCI image refuses the update here), the images the parts run now and their release files
// are recorded, and a replacement an earlier, finished update left uncommitted is committed.
func (r NativeCoreRuntime) loadCoreImages(ctx context.Context, j CoreJournal) (coreImageRecord, error) {
	if existing, err := readCoreImageRecord(r.Root, j); err == nil {
		return existing, nil
	}
	if !r.Parts.ready() {
		return coreImageRecord{}, fmt.Errorf("core parts are unavailable")
	}
	for _, name := range coreParts {
		if err := r.Parts.Parts.Commit(ctx, name); err != nil {
			return coreImageRecord{}, fmt.Errorf("an earlier update's %s: %w", name+corepart.PreviousSuffix, err)
		}
	}
	record := coreImageRecord{Schema: coreImageRecordSchema, RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256,
		Images: map[string]corepart.Image{}, Running: map[string]string{}, Files: map[string][]byte{}}
	for _, role := range []string{"cp", "ui"} {
		changed, err := coreChanged(j, role)
		if err != nil {
			return record, err
		}
		if !changed {
			continue
		}
		member, err := coreServiceMember(j.Target, role)
		if err != nil {
			return record, err
		}
		file, err := r.Cache.Path(member.Artifact)
		if err != nil {
			return record, err
		}
		if ok, err := r.Cache.cached(member.Artifact); err != nil || !ok {
			return record, fmt.Errorf("the %s release file is not in the cache", role)
		}
		image, err := r.Parts.Load(ctx, file)
		if err != nil {
			return record, err
		}
		if err := corepart.SaveArtifactDigest(member.Artifact.SHA256, image.Digest); err != nil {
			return record, err
		}
		record.Images[role] = image
	}
	for _, name := range coreParts {
		digest, found, err := r.Checkpoint.coreContainerImage(ctx, name)
		if err != nil {
			return record, err
		}
		if !found {
			return record, fmt.Errorf("%s is missing", name)
		}
		record.Running[name] = digest
	}
	selection, err := recordCoreSelection(CoreManager{Root: r.Root}, j)
	if err != nil {
		return record, err
	}
	record.Files[coreSelectionPath()] = selection
	for _, path := range []string{coreMarkerPath("cp"), coreMarkerPath("ui")} {
		raw, err := readCoreFolderFile(path, 1<<20)
		if err != nil {
			return record, fmt.Errorf("the installed release files of the core parts: %w", err)
		}
		record.Files[path] = raw
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return record, err
	}
	return record, atomicWrite(r.imageRecordPath(j.RequestID), raw, 0600)
}

func coreImagesEvidence(record coreImageRecord) string {
	evidence := "complete scoped membership/cache and previous running host verified"
	for _, role := range []string{"cp", "ui"} {
		if image, ok := record.Images[role]; ok {
			evidence += "; " + role + " image " + image.Digest + " loaded"
		} else {
			evidence += "; " + role + " unchanged"
		}
	}
	return evidence
}

// applyCorePart is apply-cp's and apply-ui's change: the part's release files are written into its host folder and
// its new container is made from the loaded image (the old one stays as <name>-previous); an unchanged part's held
// container is started again. Run again after an interruption it finishes what is left.
func (r NativeCoreRuntime) applyCorePart(ctx context.Context, j CoreJournal, role string) error {
	if !r.Parts.ready() {
		return fmt.Errorf("core parts are unavailable")
	}
	record, err := readCoreImageRecord(r.Root, j)
	if err != nil {
		return err
	}
	name := corepart.Control
	if role == "ui" {
		name = corepart.UI
	}
	image, changed := record.Images[role]
	var spec corepart.Spec
	if changed {
		// The folder first (it may hold what the new release reads), then the release files.
		if spec, err = r.Parts.Spec(ctx, name, image); err != nil {
			return err
		}
	}
	if role == "cp" {
		if err := installCoreSelection(CoreManager{Root: r.Root}, j); err != nil {
			return err
		}
	}
	if !changed {
		return r.Parts.Parts.Start(ctx, name)
	}
	member, err := coreServiceMember(j.Target, role)
	if err != nil {
		return err
	}
	if err := writeCoreMarker(coreComponentMarker{Schema: "youeye.core-component.v1", Role: role, RequestID: j.RequestID,
		ManifestSHA256: j.ManifestSHA256, ArtifactSHA256: member.Artifact.SHA256}); err != nil {
		return err
	}
	return r.Parts.Parts.Replace(ctx, spec)
}

// applyIdentity runs in apply-cp once the new Control Panel's schema is done: YouEye ID's container is made from the
// same image (or, unchanged, started again), and the step waits until it answers.
func (r NativeCoreRuntime) applyIdentity(ctx context.Context, j CoreJournal) error {
	if !r.Parts.ready() {
		return fmt.Errorf("core parts are unavailable")
	}
	record, err := readCoreImageRecord(r.Root, j)
	if err != nil {
		return err
	}
	if image, changed := record.Images["cp"]; changed {
		spec, err := r.Parts.Spec(ctx, corepart.Identity, image)
		if err != nil {
			return err
		}
		if err := r.Parts.Parts.Replace(ctx, spec); err != nil {
			return err
		}
	} else if err := r.Parts.Parts.Start(ctx, corepart.Identity); err != nil {
		return err
	}
	ready, cancel := context.WithTimeout(ctx, r.identityReadyTimeout())
	defer cancel()
	return r.Parts.IdentityReady(ready)
}

func (r NativeCoreRuntime) identityReadyTimeout() time.Duration {
	if r.IdentityReadyTimeout > 0 {
		return r.IdentityReadyTimeout
	}
	return 3 * time.Minute
}

// restoreCoreParts runs first in the recovery fence: each part a request replaced gets its old container back
// (stopped, still held by the checkpoint) and the new one goes. With nothing replaced it changes nothing.
func (p NativeCoreCheckpoint) restoreCoreParts(ctx context.Context) error {
	if p.Parts.API == nil {
		return nil
	}
	for _, name := range coreParts {
		if err := p.Parts.Restore(ctx, name, false); err != nil && !errors.Is(err, corepart.ErrNotFound) {
			return err
		}
	}
	return nil
}

// recoverCoreParts runs in recovery-health: the parts' release files as they were go back into their folders and
// the old containers start (the Control Panel, YouEye ID, the dashboard), then YouEye ID must answer.
func (r NativeCoreRuntime) recoverCoreParts(ctx context.Context, j CoreJournal) (string, error) {
	if !r.Parts.ready() {
		return "", fmt.Errorf("core parts are unavailable")
	}
	record, err := readCoreImageRecord(r.Root, j)
	if err != nil {
		return "", err
	}
	for path, raw := range record.Files {
		if path != coreSelectionPath() && path != coreMarkerPath("cp") && path != coreMarkerPath("ui") {
			return "", fmt.Errorf("the image record names a foreign file")
		}
		if _, err := corepart.WriteFile(path, raw); err != nil {
			return "", err
		}
	}
	for _, name := range coreParts {
		if err := r.Parts.Parts.Restore(ctx, name, true); err != nil {
			return "", err
		}
		digest, _, err := r.Checkpoint.coreContainerImage(ctx, name)
		if err != nil {
			return "", err
		}
		if digest != record.Running[name] {
			return "", fmt.Errorf("%s does not run the image it ran before the update", name)
		}
	}
	ready, cancel := context.WithTimeout(ctx, r.identityReadyTimeout())
	defer cancel()
	if err := r.Parts.IdentityReady(ready); err != nil {
		return "", err
	}
	return "previous core parts and their release files restored and started", nil
}

// commitCoreParts removes the old containers a finished update kept, and their images. Best effort: what is left
// stays for the next finished update (verify-members commits it first). A part that runs a tried image (`youeye core
// try`) keeps the release's container its try kept, and one whose container is missing (a replacement under way)
// keeps what it has. A tried container an update kept goes like any other, but not while a try runs (it holds the try
// lock; this holds it for the loop): its --undo of a kept try keeps the try so until the release's answers.
func (r NativeCoreRuntime) commitCoreParts(ctx context.Context, out *CorePruneResult) {
	if r.Parts.Parts.API == nil || !r.Services.coreNoUnfinishedRequest() {
		return
	}
	tryRunning := true
	if unlock, err := corepart.LockTry(); err == nil {
		tryRunning = false
		defer unlock()
	}
	for _, name := range coreParts {
		pending, err := r.Parts.Parts.Pending(ctx, name)
		if err != nil || !pending {
			continue
		}
		current, found, err := r.Parts.Parts.Inspect(ctx, name)
		if err != nil || !found || corepart.IsTry(current) {
			continue
		}
		if kept, found, err := r.Parts.Parts.Inspect(ctx, name+corepart.PreviousSuffix); err != nil || !found || (tryRunning && corepart.IsTry(kept)) {
			continue
		}
		if err := r.Parts.Parts.Commit(ctx, name); err != nil {
			out.Left = append(out.Left, name+corepart.PreviousSuffix+" ("+err.Error()+")")
			logging.Linef("core-update", "", "%s%s stays: %v", name, corepart.PreviousSuffix, err)
			continue
		}
		out.Pruned = append(out.Pruned, "the replaced "+name)
	}
}

// NoUnfinishedRequest reports that no System update request is unfinished and the platform is not reserved (the
// guard the pruning of finished updates uses); disk care starts a scrub or TRIM only then.
func (r NativeCoreRuntime) NoUnfinishedRequest() bool { return r.Services.coreNoUnfinishedRequest() }

// CoreSystemIdle is that guard for work outside an update that changes a core part (`youeye core try`): no System
// update request is unfinished, no independent copy is being prepared and nothing reserved the platform. stateRoot is
// the System update's state (CoreStatePath), dataRoot the data disk.
func CoreSystemIdle(stateRoot, dataRoot string) bool {
	return NativeCoreServices{Checkpoint: NativeCoreCheckpoint{Root: stateRoot, DataRoot: dataRoot}}.coreNoUnfinishedRequest()
}

// coreNoUnfinishedRequest: nothing owns the platform lifecycle and the current
// request, if any, has ended. Unreadable state counts as unfinished.
func (s NativeCoreServices) coreNoUnfinishedRequest() bool {
	m := CoreManager{Root: s.Checkpoint.Root}
	j, err := m.Read()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false
	}
	if err == nil && j.Phase != "committed" && j.Phase != "cancelled" && j.Phase != "rolled-back" {
		return false
	}
	// An independent copy that is being prepared owns this installation, as it does for the coordinator.
	if copy, err := m.readCopy(); (err == nil && copy.Phase != "committed") || (err != nil && !errors.Is(err, os.ErrNotExist)) {
		return false
	}
	barrier := CoreLifecycleBarrier{Root: filepath.Join(s.Checkpoint.DataRoot, "state", "app-updates")}
	if _, err := barrier.Read(); !errors.Is(err, os.ErrNotExist) {
		return false
	}
	_, err = barrier.ReadCopy()
	return errors.Is(err, os.ErrNotExist)
}

// VerifyCoreContainerImage compares the image a core container was made from with the image the release file
// artifact holds. Strict refuses a container made from another image; record only counts it. A file Spine never
// loaded on this box is counted as unrecorded.
func (p NativeCoreCheckpoint) VerifyCoreContainerImage(ctx context.Context, name, artifact string, mode CorePayloadMode) (CorePayloadFindings, error) {
	var found CorePayloadFindings
	digest, err := corepart.ArtifactDigest(artifact)
	if err != nil {
		return found, err
	}
	actual, exists, err := p.coreContainerImage(ctx, name)
	if err != nil {
		return found, err
	}
	if !exists {
		return found, fmt.Errorf("%s is missing", name)
	}
	switch {
	case digest == "":
		found.note(name, "unrecorded-path")
	case actual != digest:
		found.note(name, "changed-image")
	}
	if mode == CorePayloadStrict && found.Differs() {
		return found, &CorePayloadDifferenceError{Findings: found}
	}
	return found, nil
}

// recordedSelectionStandsFor decides whether the bytes recorded for the Control Panel stand for the release
// expected. The exact document does. So does another document of the same build that this box retains under its own
// digest and that names the same payloads and compatibility (a promotion's earlier document).
func (m CoreManager) recordedSelectionStandsFor(recorded []byte, expected CoreHostSelection) bool {
	if bytes.Equal(recorded, expected.Raw) {
		return true
	}
	release, digest, err := releasecache.ParseCoreRelease(recorded)
	if err != nil {
		return false
	}
	retained, _, err := m.Selection(digest)
	if err != nil || !bytes.Equal(retained.Raw, recorded) {
		return false
	}
	wanted, _, err := releasecache.ParseCoreRelease(expected.Raw)
	return err == nil && sameCorePayloads(release, wanted)
}

// recordCoreSelection reads the document the Control Panel has recorded, before an update changes anything, and
// returns what a recovery writes back: the previous release's exact document. A document that does not stand for
// the previous release refuses the update.
func recordCoreSelection(m CoreManager, j CoreJournal) ([]byte, error) {
	previous, _, err := m.Selection(j.Previous.ManifestSHA256)
	if err != nil {
		return nil, err
	}
	actual, err := readCoreFolderFile(coreSelectionPath(), 1<<20)
	if err != nil {
		return nil, fmt.Errorf("the installed release files of the core parts: %w", err)
	}
	if !m.recordedSelectionStandsFor(actual, previous) {
		return nil, fmt.Errorf("CP selection differs from retained transition")
	}
	return previous.Raw, nil
}

// installCoreSelection gives the Control Panel the request's document (apply-cp).
func installCoreSelection(m CoreManager, j CoreJournal) error {
	next, _, err := m.Selection(j.ManifestSHA256)
	if err != nil {
		return err
	}
	_, err = corepart.WriteFile(coreSelectionPath(), next.Raw)
	return err
}

// RecordPromotedSelection runs in the health action of a metadata-only request, before the health checks: the
// Control Panel gets the promoted document, so that what it records is the installed release. It replaces only a
// document of the same build, and writing the same bytes again changes nothing.
func (s NativeCoreServices) RecordPromotedSelection(ctx context.Context, request string) error {
	m := CoreManager{Root: s.Checkpoint.Root}
	j, err := m.Read()
	if err != nil || j.RequestID != request || j.Phase != "applying" || !j.MetadataOnly {
		return fmt.Errorf("active metadata-only core request required")
	}
	active := false
	for _, step := range j.Steps {
		if step.Name == "authenticated-health" && step.State == "started" {
			active = true
		}
	}
	if !active {
		return fmt.Errorf("coordinator has not started core health action")
	}
	machine, err := s.Checkpoint.observeMachine()
	if err != nil || machine != j.Previous.Machine {
		return fmt.Errorf("core selection machine changed")
	}
	return recordPromotedCoreSelection(m, j)
}

// recordPromotedCoreSelection writes a metadata-only request's document over one that stands for it.
func recordPromotedCoreSelection(m CoreManager, j CoreJournal) error {
	if !j.MetadataOnly {
		return fmt.Errorf("active metadata-only core request required")
	}
	next, _, err := m.Selection(j.ManifestSHA256)
	if err != nil {
		return err
	}
	actual, err := readCoreFolderFile(coreSelectionPath(), 1<<20)
	if err != nil {
		return err
	}
	// The target names the previous release's payloads (validateCoreSteps), so a document that stands for the
	// target stands for the previous release too.
	if !m.recordedSelectionStandsFor(actual, next) {
		return fmt.Errorf("CP selection differs from retained transition")
	}
	_, err = corepart.WriteFile(coreSelectionPath(), next.Raw)
	return err
}

// openCorePayloadDirectory opens rel under root one component at a time, following no link.
func openCorePayloadDirectory(root int, rel string) (*os.File, error) {
	fd, err := unix.Dup(root)
	if err != nil {
		return nil, err
	}
	unix.CloseOnExec(fd)
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." {
			unix.Close(fd)
			return nil, fmt.Errorf("unsafe core directory")
		}
		next, err := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		unix.Close(fd)
		if err != nil {
			return nil, fmt.Errorf("core directory is unavailable or linked")
		}
		fd = next
	}
	return os.NewFile(uintptr(fd), rel), nil
}

func readCoreContainerStateAt(dir *os.File, name string) ([]byte, error) {
	return readCoreContainerStateAtLimit(dir, name, 16384)
}

func readCoreContainerStateAtLimit(dir *os.File, name string, limit int64) ([]byte, error) {
	var owner unix.Stat_t
	if unix.Fstat(int(dir.Fd()), &owner) != nil || owner.Mode&0022 != 0 {
		return nil, fmt.Errorf("unsafe core component state directory")
	}
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), "core-component-state")
	defer file.Close()
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Mode&07777 != 0600 || stat.Uid != owner.Uid || stat.Size < 1 || stat.Size > limit {
		return nil, fmt.Errorf("unsafe core component state file")
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(raw)) > limit {
		return nil, fmt.Errorf("invalid core component state file")
	}
	return raw, nil
}

// nativeCoreContainerPID is a running container's init process on the host.
func nativeCoreContainerPID(ctx context.Context, container string) (int, error) {
	var state struct {
		PID    int    `json:"pid"`
		Status string `json:"status"`
	}
	found, err := corepart.NewSocketAPI().Get(ctx, "/1.0/instances/"+container+"/state?project=default", &state)
	if err != nil || !found {
		return 0, fmt.Errorf("core container state unavailable")
	}
	if state.PID <= 1 || state.Status != "Running" {
		return 0, fmt.Errorf("core container is not running")
	}
	return state.PID, nil
}
