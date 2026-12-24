package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/jsonkeep"
)

// An installer older than the release the first start chose wrote an older
// image. The first start then writes the release's own image, before the first
// deployment, so the box ends as if the current installer had been used: both
// System slots, Recovery and the boot files Recovery repairs from hold that
// image, and the installer's manifest on State is the release's.
//
// The order keeps a startable System at every moment:
//  1. from the running slot: the other slot, Recovery, their boot files;
//  2. a restart into the other slot, as a trial (one boot; the running slot
//     stays the default);
//  3. from there: that slot becomes the default (ConfirmFirstImage, before
//     anything waits for a network), then the slot the installer had started,
//     the boot files on State, the manifest, and the slot record.
//
// first-deploy/image.json says how far it is. It is not the update journal:
// no release is installed yet, so there is nothing to go back to but the
// installer's own slot.

const FirstImageSchema = "youeye.first-image.v1"

// Phases of FirstImageRecord. Fields and phases are only ever added.
const (
	FirstImageWriting   = "writing"
	FirstImageTrial     = "trial"
	FirstImageConfirmed = "confirmed"
	FirstImageFinished  = "finished"
	FirstImageFailed    = "failed"
)

const firstImageTrials = 3

// FirstImageRecord is first-deploy/image.json.
type FirstImageRecord struct {
	Schema          string `json:"schema"`
	Release         string `json:"release"`
	ApplianceSHA256 string `json:"appliance_sha256"`
	ImageVersion    string `json:"image_version"`
	FromImage       string `json:"from_image"`
	FromSlot        string `json:"from_slot"`
	TargetSlot      string `json:"target_slot"`
	Phase           string `json:"phase"`
	Trials          int    `json:"trials,omitempty"`
	// BootID is the boot that asked for the trial: until another one runs, the
	// restart has not happened.
	BootID    string `json:"boot_id,omitempty"`
	UpdatedAt string `json:"updated_at"`
}

// ErrFirstImageFailed: the release's image did not start on this machine.
var ErrFirstImageFailed = errors.New("the new System did not start")

// FirstImage writes the chosen release's image at the first start. Manager
// supplies the same devices, commands and paths as an image update.
type FirstImage struct {
	Manager       *Manager
	Root          string // the bootstrap State directory
	InstallerRoot string // the installer's State directory
	RecordPath    string
	CompletePath  string
	Cache         CoreArtifactCache
	// Progress gets a plain sentence and a percentage, and may be nil.
	Progress func(detail string, percent int)
	// StallLimit ends a download that brings nothing for that long.
	StallLimit time.Duration
	// beforeWrite lets tests stop the box before any write.
	beforeWrite func() error
}

func (f FirstImage) write(do func() error) error {
	if f.beforeWrite != nil {
		if err := f.beforeWrite(); err != nil {
			return err
		}
	}
	return do()
}

// FirstImagePath is the record of the installed appliance.
const FirstImagePath = appliance.StateMountpoint + "/first-deploy/image.json"

// InstalledFirstImage is the FirstImage of the installed appliance.
func InstalledFirstImage() FirstImage {
	return FirstImage{Manager: NewDefault(), Root: CoreBootstrapPath, InstallerRoot: filepath.Dir(CoreInstalledBundlePath),
		RecordPath: FirstImagePath, CompletePath: FirstDeployCompletePath, Cache: NewRuntimeCoreArtifactCache(CoreUpdateCachePath)}
}

// FirstImageResult says what the caller does next.
type FirstImageResult struct {
	// RestartRequested: the box restarts into the new image; stop here.
	RestartRequested bool `json:"restart_requested"`
	// Changed: this run finished writing the image.
	Changed bool `json:"changed"`
}

func (f FirstImage) report(detail string, percent int) {
	if f.Progress != nil {
		f.Progress(detail, percent)
	}
}

// Record reads first-deploy/image.json; os.ErrNotExist when there is none.
func (f FirstImage) Record() (FirstImageRecord, error) {
	var record FirstImageRecord
	raw, err := ReadCoreState(f.RecordPath, 65536)
	if err != nil {
		return record, err
	}
	if json.Unmarshal(raw, &record) != nil || record.Schema != FirstImageSchema {
		return record, errors.New("the record of the first image is unreadable")
	}
	return record, nil
}

func (f FirstImage) save(record FirstImageRecord) error {
	record.Schema, record.UpdatedAt = FirstImageSchema, f.Manager.now()
	previous, _ := os.ReadFile(f.RecordPath)
	raw, err := jsonkeep.Marshal(record, previous)
	if err != nil {
		return err
	}
	return f.write(func() error { return atomicWrite(f.RecordPath, raw, 0600) })
}

// Retry lets a failed image be tried again (the person chose Try again).
func (f FirstImage) Retry() error {
	record, err := f.Record()
	if errors.Is(err, os.ErrNotExist) || (err == nil && record.Phase != FirstImageFailed) {
		return nil
	}
	if err != nil {
		return err
	}
	record.Phase, record.Trials = FirstImageWriting, 0
	return f.save(record)
}

func (f FirstImage) running() (appliance.Manifest, string, error) {
	var running appliance.Manifest
	raw, err := os.ReadFile(f.Manager.config.CurrentManifestPath)
	if err != nil {
		return running, "", err
	}
	if running, err = appliance.ParseManifest(raw); err != nil {
		return running, "", err
	}
	cmdline, err := os.ReadFile(f.Manager.config.KernelCmdlinePath)
	if err != nil {
		return running, "", err
	}
	slot, err := appliance.SystemSlotFromKernelCommandLine(string(cmdline))
	return running, slot, err
}

// Confirm makes the running slot the one that starts until setup is done. It
// needs no network and runs first at every start, for two reasons: a new image
// that started once is kept, and starts that are cut off while the box waits
// for a network don't use up the slot's boot count, which would end in
// Recovery.
func (f FirstImage) Confirm(ctx context.Context) error {
	running, slot, err := f.running()
	if err != nil {
		return err
	}
	record, err := f.Record()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	trial := err == nil && record.Phase == FirstImageTrial && record.TargetSlot == slot && record.ImageVersion == running.ImageVersion
	if err := f.bootctl(ctx, "set-default", stableEntryID(slot)); err != nil {
		if trial || ctx.Err() != nil {
			return err
		}
		// A computer whose firmware refuses it can still be set up: the slot
		// that runs is the installer's own choice already.
		fmt.Fprintf(os.Stderr, "first start: this slot could not be made the one that starts: %v\n", err)
	}
	if trial {
		record.Phase = FirstImageConfirmed
		return f.save(record)
	}
	return nil
}

func (f FirstImage) bootctl(ctx context.Context, args ...string) error {
	return f.write(func() error {
		if output, err := f.Manager.config.Run(ctx, "bootctl", args...); err != nil {
			return fmt.Errorf("choose which System starts: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return nil
	})
}

// Continue goes on from wherever the last run stopped. It returns a *FirstWait
// when the release server is the reason it can't.
func (f FirstImage) Continue(ctx context.Context) (FirstImageResult, error) {
	var result FirstImageResult
	release, _, err := ReadCoreSelection(f.Root)
	if err != nil {
		return result, err
	}
	member, err := coreApplianceMember(release)
	if err != nil {
		return result, err
	}
	installed, err := ReadCoreState(filepath.Join(f.InstallerRoot, "appliance-manifest.json"), maxManifestBytes)
	if err != nil {
		return result, fmt.Errorf("read the installed image's manifest: %w", err)
	}
	record, recordErr := f.Record()
	if recordErr != nil && !errors.Is(recordErr, os.ErrNotExist) {
		return result, recordErr
	}
	same := bytesDigest(installed) == member.Artifact.SHA256
	if same && (recordErr != nil || record.Phase == FirstImageFinished) {
		return result, nil
	}
	// From here on slots are written, which only a box without an installed
	// release may do.
	for _, path := range []string{filepath.Join(f.Manager.config.CoreStatePath, "committed.json"), f.CompletePath} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return result, errors.New("this box has an installed release; its image changes only with an update")
		}
	}
	selection, err := ReadCoreBootstrapSelection(f.Root)
	if err != nil {
		return result, err
	}
	raw := installed
	if !same {
		if raw, err = f.manifest(ctx, selection, member); err != nil {
			return result, err
		}
	}
	bundle, err := parseImageBundle(raw, member)
	if err != nil {
		return result, err
	}
	running, slot, err := f.running()
	if err != nil {
		return result, err
	}
	if recordErr != nil || record.ApplianceSHA256 != member.Artifact.SHA256 {
		record = FirstImageRecord{}
	}
	if bundle.ImageVersion == running.ImageVersion && bundle.BuildID == running.BuildID && bundle.SourceTree == running.SourceTree {
		if err := f.finish(ctx, selection, bundle, raw, slot, record); err != nil {
			return result, err
		}
		result.Changed = true
		return result, nil
	}
	if same {
		return result, errors.New("the running image is not the one the installer wrote")
	}
	bootID, err := os.ReadFile(f.Manager.config.BootIDPath)
	if err != nil {
		return result, err
	}
	boot := strings.TrimSpace(string(bootID))
	switch record.Phase {
	case FirstImageFailed:
		return result, f.failed(release.Version)
	case FirstImageTrial:
		if record.BootID != boot {
			if record.Trials >= firstImageTrials {
				record.Phase = FirstImageFailed
				if err := f.save(record); err != nil {
					return result, err
				}
				return result, f.failed(release.Version)
			}
			record.Trials++
		}
	default:
		policy, err := LoadReleasePolicy(filepath.Join(f.Root, "release-policy.json"))
		if err != nil {
			return result, err
		}
		if err := imageUpgrade(running, raw, member, policy, release.Version); err != nil {
			return result, err
		}
		record = FirstImageRecord{Release: release.Version, ApplianceSHA256: member.Artifact.SHA256, ImageVersion: bundle.ImageVersion,
			FromImage: running.ImageVersion, FromSlot: slot, TargetSlot: otherSlot(slot), Phase: FirstImageWriting}
		if err := f.save(record); err != nil {
			return result, err
		}
		if err := f.writeTarget(ctx, selection, bundle, slot); err != nil {
			return result, err
		}
		record.Phase, record.Trials = FirstImageTrial, 1
	}
	record.BootID = boot
	if err := f.save(record); err != nil {
		return result, err
	}
	f.report("Restarting into YouEye "+releasecache.DisplayVersion(release.Version), 30)
	if err := f.bootctl(ctx, "set-oneshot", stableEntryID(record.TargetSlot)); err != nil {
		return result, err
	}
	if output, err := f.Manager.config.Run(ctx, "systemctl", "--no-block", "reboot"); err != nil {
		return result, fmt.Errorf("restart into the new System: %w: %s", err, strings.TrimSpace(string(output)))
	}
	result.RestartRequested = true
	return result, nil
}

func (f FirstImage) failed(version string) error {
	return fmt.Errorf("%w: YouEye %s was written to this drive, but it did not start on this machine three times. The installer's own version still runs. Try again, or install again with the current installer",
		ErrFirstImageFailed, releasecache.DisplayVersion(version))
}

func otherSlot(slot string) string {
	if slot == "A" {
		return "B"
	}
	return "A"
}

// manifest returns the release's image manifest, checked against its digest.
func (f FirstImage) manifest(ctx context.Context, selection CoreHostSelection, member releasecache.CoreMember) ([]byte, error) {
	if err := f.fetch(ctx, selection, map[string]bool{"appliance": true}, nil); err != nil {
		return nil, err
	}
	path, err := f.Cache.Path(member.Artifact)
	if err != nil {
		return nil, err
	}
	return ReadCoreState(path, maxManifestBytes)
}

// fetch downloads what is missing of roles into the update cache on Data. An
// interrupted download goes on where it stopped; one that brings nothing for
// StallLimit ends, so the box checks its network again.
func (f FirstImage) fetch(ctx context.Context, selection CoreHostSelection, roles map[string]bool, progress func(done int64)) error {
	stall := f.StallLimit
	if stall <= 0 {
		stall = 3 * time.Minute // checking all the files takes less
	}
	download, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		last, since := int64(-1), time.Now()
		tick := time.NewTicker(min(2*time.Second, stall/4+time.Millisecond))
		defer tick.Stop()
		for {
			select {
			case <-download.Done():
				return
			case <-tick.C:
			}
			done := f.cachedBytes()
			if done != last {
				last, since = done, time.Now()
			} else if time.Since(since) > stall {
				cancel(errors.New("the download stopped"))
				return
			}
			if progress != nil {
				progress(done)
			}
		}
	}()
	_, _, err := f.Cache.stage(download, selection, roles)
	cause := context.Cause(download)
	cancel(nil)
	<-watched
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return ctx.Err()
	case cause != nil:
		return releaseServerWait(cause)
	case releaseServerFailure(err):
		return releaseServerWait(err)
	}
	return err
}

func (f FirstImage) cachedBytes() int64 {
	var total int64
	entries, _ := os.ReadDir(filepath.Join(f.Cache.Root, "blobs"))
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
	}
	return total
}

// stageFiles fetches the image's files and returns where they are, by role.
func (f FirstImage) stageFiles(ctx context.Context, selection CoreHostSelection, bundle imageBundle) (map[string]string, error) {
	release, _, err := releasecache.ParseCoreRelease(selection.Raw)
	if err != nil {
		return nil, err
	}
	roles, paths := map[string]bool{}, map[string]string{}
	total := int64(0)
	for _, role := range firstImageRoles {
		member, ok := release.Member(role)
		asset, assetErr := bundle.asset(role)
		if !ok || assetErr != nil || member.Artifact.SHA256 != asset.SHA256 || member.Artifact.SizeBytes != asset.SizeBytes {
			return nil, fmt.Errorf("the release's %s differs from its image manifest", role)
		}
		if paths[role], err = f.Cache.Path(member.Artifact); err != nil {
			return nil, err
		}
		roles[role] = true
		total += asset.SizeBytes
	}
	label := "Downloading YouEye " + releasecache.DisplayVersion(release.Version)
	f.report(label, 6)
	err = f.fetch(ctx, selection, roles, func(done int64) {
		f.report(fmt.Sprintf("%s: %d of %d MB", label, min(done, total)>>20, total>>20), 6+int(min(done, total)*14/total))
	})
	return paths, err
}

func (f FirstImage) layout(slot string) (Layout, error) {
	layout, err := f.Manager.config.DiscoverLayout(slot)
	if err != nil {
		return layout, err
	}
	state, err := appliance.LoadState(f.Manager.config.StatePath)
	if err != nil {
		return layout, err
	}
	if err := validateLayoutAgainstState(layout, state); err != nil {
		return layout, err
	}
	if mounted(layout.Recovery) {
		return layout, errors.New("the Recovery partition is in use")
	}
	return layout, nil
}

// writeTarget writes the other slot, Recovery and their boot files. The slot's
// boot entry goes first and comes back last, so a half-written System is never
// offered.
func (f FirstImage) writeTarget(ctx context.Context, selection CoreHostSelection, bundle imageBundle, slot string) error {
	paths, err := f.stageFiles(ctx, selection, bundle)
	if err != nil {
		return err
	}
	layout, err := f.layout(slot)
	if err != nil {
		return err
	}
	recovery, err := bundle.asset("internal-recovery")
	if err != nil {
		return err
	}
	if _, size := recovery.written(); size > layout.Recovery.Size {
		return errors.New("the release's Recovery doesn't fit this drive")
	}
	if err := f.verifyESP(ctx, layout); err != nil {
		return err
	}
	if err := f.bootctl(ctx, "set-default", stableEntryID(slot)); err != nil {
		return err
	}
	f.report("Writing the new System", 21)
	if err := f.writeSlot(ctx, layout, bundle, paths); err != nil {
		return err
	}
	f.report("Writing Recovery", 26)
	if err := f.writePartition(ctx, paths["internal-recovery"], recovery, layout.Recovery.Path); err != nil {
		return fmt.Errorf("Recovery: %w", err)
	}
	if err := f.writeBootFile(paths["recovery-uki"], bundle, "recovery-uki", "youeye-recovery.efi"); err != nil {
		return err
	}
	return f.writeEntry(layout, bundle)
}

// writeSlot writes the inactive slot and its boot file, without its entry.
func (f FirstImage) writeSlot(ctx context.Context, layout Layout, bundle imageBundle, paths map[string]string) error {
	if err := f.write(func() error { return f.Manager.callRemoveBootEntries(layout) }); err != nil {
		return err
	}
	root, err := bundle.asset("system-root")
	if err != nil {
		return err
	}
	if _, size := root.written(); size > layoutDeviceForSlot(layout, layout.InactiveSlot).Size {
		return errors.New("the release's System doesn't fit this drive")
	}
	if err := f.writePartition(ctx, paths["system-root"], root, layout.InactiveDevice); err != nil {
		return fmt.Errorf("System %s: %w", layout.InactiveSlot, err)
	}
	slot := strings.ToLower(layout.InactiveSlot)
	return f.writeBootFile(paths["system-"+slot+"-uki"], bundle, "system-"+slot+"-uki", "youeye-system-"+slot+".efi")
}

func (f FirstImage) writePartition(ctx context.Context, source string, asset imageAsset, target string) error {
	digest, size := asset.written()
	if err := f.write(func() error { return nil }); err != nil {
		return err
	}
	if asset.Compression == "" {
		if output, err := f.Manager.config.Run(ctx, "dd", "if="+source, "of="+target, "bs=16M", "conv=fsync", "status=none"); err != nil {
			return fmt.Errorf("write: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return f.Manager.verifyRootReadback(ctx, target, Artifact{UncompressedSHA256: digest, UncompressedSizeBytes: size})
	}
	return f.Manager.callWriteRoot(ctx, source, Artifact{UncompressedSHA256: digest, UncompressedSizeBytes: size}, target)
}

func (f FirstImage) verifyESP(ctx context.Context, layout Layout) error {
	return f.Manager.verifyESPMount(ctx, layout.ESP.Path, filepath.Join(f.Manager.config.ESPMountpoint, "loader", "entries"))
}

func (f FirstImage) writeBootFile(source string, bundle imageBundle, role, name string) error {
	return f.copyBootFile(source, bundle, role, filepath.Join(f.Manager.config.ESPMountpoint, "EFI", "YouEye", name))
}

func (f FirstImage) copyBootFile(source string, bundle imageBundle, role, target string) error {
	asset, err := bundle.asset(role)
	if err != nil {
		return err
	}
	if err := f.write(func() error { return atomicCopy(source, target, 0644) }); err != nil {
		return err
	}
	if err := verifyFile(target, asset.SizeBytes, asset.SHA256); err != nil {
		return fmt.Errorf("check the boot file %s: %w", filepath.Base(target), err)
	}
	return syncDirectory(filepath.Dir(target))
}

// writeEntry adds the slot's boot entry, not counted: the default decides
// what starts until the first deployment is done.
func (f FirstImage) writeEntry(layout Layout, bundle imageBundle) error {
	slot := strings.ToLower(layout.InactiveSlot)
	entry := fmt.Sprintf("title YouEye System %s\nsort-key youeye-system\nversion %s-%s\nefi /EFI/YouEye/youeye-system-%s.efi\n", layout.InactiveSlot, bundle.ImageVersion, slot, slot)
	path := filepath.Join(f.Manager.config.ESPMountpoint, "loader", "entries", stableEntryID(layout.InactiveSlot))
	return f.write(func() error { return atomicWrite(path, []byte(entry), 0644) })
}

// finish runs from the new image: it brings the installer's slot and State's
// copies along. The manifest is written after everything it describes, and the
// slot record last.
func (f FirstImage) finish(ctx context.Context, selection CoreHostSelection, bundle imageBundle, manifest []byte, slot string, record FirstImageRecord) error {
	if record.Phase == "" {
		record = FirstImageRecord{ApplianceSHA256: bytesDigest(manifest), ImageVersion: bundle.ImageVersion, FromSlot: otherSlot(slot), TargetSlot: slot}
	}
	manifestPath := filepath.Join(f.InstallerRoot, "appliance-manifest.json")
	installed, err := os.ReadFile(manifestPath)
	if err != nil {
		return err
	}
	if bytesDigest(installed) != record.ApplianceSHA256 {
		paths, err := f.stageFiles(ctx, selection, bundle)
		if err != nil {
			return err
		}
		layout, err := f.layout(slot)
		if err != nil {
			return err
		}
		if err := f.verifyESP(ctx, layout); err != nil {
			return err
		}
		if err := f.bootctl(ctx, "set-default", stableEntryID(slot)); err != nil {
			return err
		}
		f.report("Writing the second copy of the System", 31)
		if err := f.writeSlot(ctx, layout, bundle, paths); err != nil {
			return err
		}
		if err := f.writeEntry(layout, bundle); err != nil {
			return err
		}
		for role, name := range map[string]string{"system-a-uki": "system-a.efi", "system-b-uki": "system-b.efi", "recovery-uki": "recovery.efi"} {
			if err := f.copyBootFile(paths[role], bundle, role, filepath.Join(f.InstallerRoot, "boot", name)); err != nil {
				return err
			}
		}
		if err := f.write(func() error { return atomicWrite(manifestPath, manifest, 0644) }); err != nil {
			return err
		}
	}
	state, err := appliance.LoadState(f.Manager.config.StatePath)
	if err != nil {
		return err
	}
	state.Slots = appliance.SlotState{Current: slot, CurrentImageVersion: bundle.ImageVersion}
	state.Transaction = appliance.TransactionState{}
	state.RecoveryVersion = bundle.RecoveryVersion
	if err := f.write(func() error { return appliance.WriteStateAtomic(f.Manager.config.StatePath, state) }); err != nil {
		return err
	}
	record.Phase = FirstImageFinished
	if err := f.save(record); err != nil {
		return err
	}
	f.dropFiles(selection)
	return nil
}

// dropFiles frees the space of the image's files; nothing needs them again.
func (f FirstImage) dropFiles(selection CoreHostSelection) {
	release, _, err := releasecache.ParseCoreRelease(selection.Raw)
	if err != nil {
		return
	}
	for _, role := range firstImageRoles {
		if member, ok := release.Member(role); ok {
			if path, err := f.Cache.Path(member.Artifact); err == nil {
				_ = os.Remove(path)
			}
		}
	}
}
