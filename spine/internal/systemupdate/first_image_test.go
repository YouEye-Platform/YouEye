package systemupdate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
)

// builtRelease is a release as it is published: its document, its image
// manifest and its files.
type builtRelease struct {
	doc      []byte
	release  releasecache.CoreRelease
	digest   string
	manifest []byte
	marker   []byte // the image's own sealed marker, which is what its root holds here
	files    map[string][]byte
}

func buildRelease(t *testing.T, version, image string, sequence uint64) builtRelease {
	t.Helper()
	raw, err := os.ReadFile("../../../releasecache/testdata/core-release-no-build.json")
	if err != nil {
		t.Fatal(err)
	}
	release, _, err := releasecache.ParseCoreRelease(raw)
	if err != nil {
		t.Fatal(err)
	}
	release.Version, release.Tag, release.Sequence = version, "youeye-v"+version, sequence
	release.Compatibility.MinimumRelease = strings.SplitN(version, "-", 2)[0]
	marker := testApplianceManifest(image, release.SourceTree)
	out := builtRelease{files: map[string][]byte{}}
	out.marker, _ = json.Marshal(marker)
	compress := func(data []byte) []byte {
		command := exec.Command("zstd", "-q", "-c")
		command.Stdin = bytes.NewReader(data)
		packed, err := command.Output()
		if err != nil {
			t.Fatal(err)
		}
		return packed
	}
	recovery := []byte("recovery of " + image)
	content := map[string][]byte{
		"system-root": compress(out.marker), "internal-recovery": compress(recovery),
		"system-a-uki": []byte("uki a of " + image), "system-b-uki": []byte("uki b of " + image), "recovery-uki": []byte("uki r of " + image),
	}
	var assets []imageAsset
	for _, role := range firstImageRoles {
		asset := imageAsset{Role: role, SHA256: checksum(content[role]), SizeBytes: int64(len(content[role]))}
		switch role {
		case "system-root":
			asset.Compression, asset.UncompressedSHA256, asset.UncompressedSizeBytes = "zstd", checksum(out.marker), int64(len(out.marker))
		case "internal-recovery":
			asset.Compression, asset.UncompressedSHA256, asset.UncompressedSizeBytes = "zstd", checksum(recovery), int64(len(recovery))
		}
		assets = append(assets, asset)
	}
	out.manifest, _ = json.Marshal(map[string]any{
		"schema": "youeye.appliance.manifest.v1", "image_version": image, "build_id": marker.BuildID, "source_tree": marker.SourceTree,
		"architecture": runtime.GOARCH, "firmware_mode": "uefi", "disk_layout": map[string]any{"version": 1},
		"state_schema_min": 1, "state_schema_max": 1, "data_schema_min": 1, "data_schema_max": 1,
		"recovery_version": "1", "release_set": marker.ReleaseSet, "artifacts": assets,
	})
	content["appliance"] = out.manifest
	for i := range release.Members {
		member := &release.Members[i]
		if data, ok := content[member.Role]; ok {
			member.Artifact.SHA256, member.Artifact.SizeBytes, member.Artifact.Release = checksum(data), int64(len(data)), ""
			out.files[member.Artifact.Name] = data
		}
		if member.BuildInputs != nil {
			inputs := []byte("inputs of " + image)
			member.BuildInputs.SHA256, member.BuildInputs.SizeBytes, member.BuildInputs.Release = checksum(inputs), int64(len(inputs)), ""
			out.files[member.BuildInputs.Name] = inputs
		}
	}
	out.doc, _ = json.Marshal(release)
	if out.release, out.digest, err = releasecache.ParseCoreRelease(out.doc); err != nil {
		t.Fatal(err)
	}
	return out
}

var errPowerCut = errors.New("power cut")

// firstBox is a freshly installed box with files for its partitions and a
// firmware that keeps the default and the one-shot entry.
type firstBox struct {
	t        *testing.T
	dir      string
	image    FirstImage
	served   map[string][]byte
	status   int
	requests int
	answers  []int // the status of every answer
	slot     string
	standard string // the default entry's slot
	once     string
	boots    int
	restarts int
	refuse   string // a slot whose image doesn't start
	writes   int
	cutAt    int // the write the power goes at; 0 for never
	free     uint64
}

const boxRepository = "https://forge.example/owner/YouEye"

func newFirstBox(t *testing.T, installed builtRelease) *firstBox {
	t.Helper()
	b := &firstBox{t: t, dir: t.TempDir(), served: map[string][]byte{}, slot: "A", standard: "", free: 1 << 40}
	state := b.path("state")
	write := func(path string, data []byte, mode os.FileMode) {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, mode); err != nil {
			t.Fatal(err)
		}
	}
	policy, _ := json.Marshal(map[string]any{"schema": ReleasePolicySchema, "repository": boxRepository, "channel": "stable", "added_later": true})
	write(filepath.Join(state, "bootstrap", "release-policy.json"), policy, 0600)
	write(filepath.Join(state, "installer", "appliance-manifest.json"), installed.manifest, 0644)
	for role, name := range map[string]string{"system-a-uki": "a", "system-b-uki": "b", "recovery-uki": "r"} {
		member, _ := installed.release.Member(role)
		data := installed.files[member.Artifact.Name]
		target := map[string]string{"a": "system-a.efi", "b": "system-b.efi", "r": "recovery.efi"}[name]
		write(filepath.Join(state, "installer", "boot", target), data, 0644)
		write(b.path("efi/EFI/YouEye/youeye-"+target), data, 0644)
	}
	write(b.path("efi/loader/entries/youeye-system-a+3-0.conf"), []byte("version 1-a\n"), 0644)
	write(b.path("efi/loader/entries/youeye-system-b+3-0.conf"), []byte("version 0-b\n"), 0644)
	write(b.path("slot-a"), installed.marker, 0600)
	write(b.path("slot-b"), installed.marker, 0600)
	write(b.path("recovery"), []byte("the installer's recovery, longer than the next"), 0600)
	record := testState()
	record.Lifecycle = appliance.LifecycleUnconfigured
	var marker appliance.Manifest
	_ = json.Unmarshal(installed.marker, &marker)
	record.Slots = appliance.SlotState{Current: "A", CurrentImageVersion: marker.ImageVersion}
	if err := appliance.WriteStateAtomic(filepath.Join(state, "appliance-state.json"), record); err != nil {
		t.Fatal(err)
	}
	oldBases, oldRepository := DownloadBasesPath, BoxRepository
	DownloadBasesPath = filepath.Join(state, "core-update", "download-bases.json")
	BoxRepository = func() (string, error) { return boxRepository, nil }
	t.Cleanup(func() { DownloadBasesPath, BoxRepository = oldBases, oldRepository })
	b.image = FirstImage{
		Root: filepath.Join(state, "bootstrap"), InstallerRoot: filepath.Join(state, "installer"),
		RecordPath: filepath.Join(state, "first-deploy", "image.json"), CompletePath: filepath.Join(state, "first-deploy", "complete"),
		Cache: CoreArtifactCache{Root: b.path("data/cache"), Client: b.client(), AvailableBytes: func(string) (uint64, error) { return b.free, nil }},
		Manager: New(Config{
			CoreStatePath: filepath.Join(state, "core-update"), CurrentManifestPath: b.path("marker"), StatePath: filepath.Join(state, "appliance-state.json"),
			JournalPath: filepath.Join(state, "system-update", "journal.json"), KernelCmdlinePath: b.path("cmdline"), BootIDPath: b.path("boot-id"),
			ESPMountpoint: b.path("efi"), Run: b.run, DiscoverLayout: b.layout, Now: func() time.Time { return time.Unix(100, 0) },
		}),
		beforeWrite: func() error {
			b.writes++
			if b.cutAt != 0 && b.writes >= b.cutAt {
				return errPowerCut
			}
			return nil
		},
	}
	b.start()
	return b
}

func (b *firstBox) path(name string) string { return filepath.Join(b.dir, name) }

func (b *firstBox) read(name string) []byte {
	b.t.Helper()
	raw, err := os.ReadFile(b.path(name))
	if err != nil {
		b.t.Fatal(err)
	}
	return raw
}

func (b *firstBox) client() *http.Client {
	return &http.Client{Transport: signedRedirectTransport(func(req *http.Request) (*http.Response, error) {
		b.requests++
		data, ok := b.served[req.URL.String()]
		answer := httptest.NewRecorder()
		switch {
		case b.status != 0:
			answer.WriteHeader(b.status)
		case !ok:
			answer.WriteHeader(http.StatusNotFound)
		default: // honours Range, like a real release server
			http.ServeContent(answer, req, "", time.Time{}, bytes.NewReader(data))
		}
		response := answer.Result()
		response.Request = req
		b.answers = append(b.answers, response.StatusCode)
		return response, nil
	})}
}

// publish makes release the head of the box's channel.
func (b *firstBox) publish(release builtRelease) {
	index, _ := json.Marshal(releasecache.ChannelIndex{Schema: releasecache.ChannelIndexSchema, Channel: "stable", PublishedAt: "2026-12-24T10:00:00Z", Products: map[string]releasecache.ChannelEntry{
		"youeye": {Repository: boxRepository, Tag: release.release.Tag, Version: release.release.Version, Document: "core-release.json", SHA256: release.digest, DownloadBase: "https://mirror.example/files"},
	}})
	b.served[boxRepository+"/releases/download/channel-stable/index.json"] = index
	base := "https://mirror.example/files/" + release.release.Tag + "/"
	b.served[base+"core-release.json"] = release.doc
	for name, data := range release.files {
		b.served[base+name] = data
	}
}

func (b *firstBox) layout(active string) (Layout, error) {
	device := func(name string, size int64) layoutDevice {
		return layoutDevice{Path: b.path(name), PartUUID: name, ParentName: "test", Size: size}
	}
	layout := Layout{ESP: device("esp-device", 1<<30), Recovery: device("recovery", 4<<30), SystemA: device("slot-a", RootSlotBytes), SystemB: device("slot-b", RootSlotBytes),
		State: layoutDevice{PartUUID: "state-partuuid"}, Data: layoutDevice{PartUUID: "data-partuuid"}, Parent: "test", ActiveSlot: active, InactiveSlot: otherSlot(active)}
	layout.ActiveDevice, layout.InactiveDevice = layoutDeviceForSlot(layout, active).Path, layoutDeviceForSlot(layout, otherSlot(active)).Path
	return layout, nil
}

func (b *firstBox) run(ctx context.Context, name string, args ...string) ([]byte, error) {
	switch name {
	case "findmnt":
		_ = os.WriteFile(b.path("esp-device"), nil, 0600)
		return []byte(b.path("esp-device") + "\n"), nil
	case "e2fsck":
		return nil, nil
	case "bootctl":
		slot := ""
		for _, candidate := range []string{"A", "B"} {
			if args[1] == stableEntryID(candidate) {
				slot = candidate
			}
		}
		if args[0] == "set-default" {
			b.standard = slot
		} else {
			b.once = slot
		}
		return nil, nil
	case "systemctl":
		b.restarts++
		return nil, nil
	case "bash", "dd":
		return exec.CommandContext(ctx, name, args...).CombinedOutput()
	}
	return nil, fmt.Errorf("unexpected command %s", name)
}

// start is the firmware and the loader: the one-shot entry, then the default,
// then slot A. A slot without an entry can't start.
func (b *firstBox) start() {
	b.t.Helper()
	slot := b.once
	b.once = ""
	if slot == "" || slot == b.refuse {
		slot = b.standard
	}
	if slot == "" {
		slot = "A"
	}
	if entries, _ := filepath.Glob(b.path("efi/loader/entries/youeye-system-" + strings.ToLower(slot) + "*.conf")); len(entries) != 1 {
		b.t.Fatalf("slot %s starts without one boot entry: %v", slot, entries)
	}
	b.slot = slot
	b.boots++
	marker := b.read("slot-" + strings.ToLower(slot))
	if _, err := appliance.ParseManifest(marker); err != nil {
		b.t.Fatalf("slot %s starts a half-written System: %v", slot, err)
	}
	for name, data := range map[string]string{"marker": string(marker), "cmdline": "root=PARTLABEL=YE-SYSTEM-" + slot + " ro", "boot-id": fmt.Sprintf("boot-%d", b.boots)} {
		if err := os.WriteFile(b.path(name), []byte(data), 0600); err != nil {
			b.t.Fatal(err)
		}
	}
}

func (b *firstBox) choice() FirstChoice {
	return FirstChoice{Root: b.image.Root, ImagePath: b.path("marker"), InstalledBundle: filepath.Join(b.image.InstallerRoot, "appliance-manifest.json"), Client: b.client()}
}

// settle runs the first start until the image is in place, restarting when
// asked to, or after a power cut.
func (b *firstBox) settle() error {
	b.t.Helper()
	for range 12 {
		err := b.image.Confirm(context.Background())
		var result FirstImageResult
		if err == nil {
			result, err = b.image.Continue(context.Background())
		}
		switch {
		case errors.Is(err, errPowerCut):
			b.cutAt = 0
			b.start()
		case err != nil:
			return err
		case result.RestartRequested:
			b.start()
		default:
			return nil
		}
	}
	return errors.New("the first start never settled")
}

func (b *firstBox) choose() FirstChoiceResult {
	b.t.Helper()
	result, err := b.choice().Select(context.Background())
	if err != nil {
		b.t.Fatal(err)
	}
	return result
}

// requireInstalled checks the end state: as if release's installer had been
// used, and every later step agrees.
func (b *firstBox) requireInstalled(release builtRelease) {
	b.t.Helper()
	for name, want := range map[string][]byte{"slot-a": release.marker, "slot-b": release.marker, "state/installer/appliance-manifest.json": release.manifest} {
		if got := b.read(name); !bytes.HasPrefix(got, want) {
			b.t.Fatalf("%s doesn't hold the release", name)
		}
	}
	image := struct {
		Version string `json:"image_version"`
	}{}
	_ = json.Unmarshal(release.manifest, &image)
	if !bytes.HasPrefix(b.read("recovery"), []byte("recovery of "+image.Version)) {
		b.t.Fatal("Recovery doesn't hold the release")
	}
	for role, name := range map[string]string{"system-a-uki": "system-a.efi", "system-b-uki": "system-b.efi", "recovery-uki": "recovery.efi"} {
		member, _ := release.release.Member(role)
		want := release.files[member.Artifact.Name]
		if !bytes.Equal(b.read("state/installer/boot/"+name), want) || !bytes.Equal(b.read("efi/EFI/YouEye/youeye-"+name), want) {
			b.t.Fatalf("boot file %s doesn't hold the release", name)
		}
	}
	state, err := appliance.LoadState(b.image.Manager.config.StatePath)
	if err != nil {
		b.t.Fatal(err)
	}
	if want := (appliance.SlotState{Current: b.slot, CurrentImageVersion: image.Version}); state.Slots != want {
		b.t.Fatalf("slots %+v, want %+v", state.Slots, want)
	}
	if b.standard != b.slot {
		b.t.Fatalf("slot %s runs, %q is the default", b.slot, b.standard)
	}
	policy, err := LoadReleasePolicy(filepath.Join(b.image.Root, "release-policy.json"))
	if err != nil || policy.CoreManifestSHA256 != release.digest {
		b.t.Fatal(policy, err)
	}
	if _, err := VerifyCoreInstalledMedia(policy, b.image.Root, b.path("marker"), filepath.Join(b.image.InstallerRoot, "appliance-manifest.json")); err != nil {
		b.t.Fatal(err)
	}
	marker, _ := appliance.ParseManifest(b.read("marker"))
	if _, err := appliance.CommitHealthySlot(b.image.Manager.config.StatePath, marker, string(b.read("cmdline"))); err != nil {
		b.t.Fatal(err)
	}
	b.requireRepair()
}

// requireRepair runs Recovery's own "Repair systemd-boot files" on the box.
func (b *firstBox) requireRepair() {
	b.t.Helper()
	if _, err := exec.LookPath("jq"); err != nil {
		b.t.Log("no jq here: Recovery's repair is not checked")
		return
	}
	bin := b.path("bin")
	_ = os.MkdirAll(bin, 0700)
	for _, name := range []string{"mount", "umount", "bootctl"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
			b.t.Fatal(err)
		}
	}
	command := exec.Command("../../../appliance/scripts/youeye-recovery", "--repair-boot")
	command.Env = append(os.Environ(), "YOUEYE_RECOVERY_PATH="+bin+":/usr/bin:/bin", "YOUEYE_RECOVERY_INSTALLER_STATE="+b.image.InstallerRoot,
		"YOUEYE_RECOVERY_CORE_RELEASE="+filepath.Join(b.image.Root, "core-release.json"), "YOUEYE_RECOVERY_APPLIANCE_STATE="+b.image.Manager.config.StatePath,
		"YOUEYE_RECOVERY_UPDATE_BOOT="+b.path("update-boot"), "YOUEYE_RECOVERY_ESP_DEVICE="+b.path("esp-device"), "YOUEYE_RECOVERY_ESP_MOUNT="+b.path("repaired"))
	if output, err := command.CombinedOutput(); err != nil {
		b.t.Fatalf("Recovery refuses to repair the boot files: %v: %s", err, output)
	}
}

func TestFirstChoiceIsMadeOnce(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	b := newFirstBox(t, installed)
	b.publish(installed)
	first := b.choose()
	if !first.Changed || first.ManifestSHA256 != installed.digest || BoxDownloadBase("youeye-v0.11.0") != "https://mirror.example/files" {
		t.Fatal(first)
	}
	if !bytes.Contains(b.read("state/bootstrap/release-policy.json"), []byte("added_later")) {
		t.Fatal("the choice dropped a field it doesn't know")
	}
	b.publish(buildRelease(t, "0.12.0", "0.12.0-dev.1", 600))
	b.requests = 0
	if again := b.choose(); again.Changed || again.ManifestSHA256 != installed.digest || b.requests != 0 {
		t.Fatal("the choice changed, or asked the network again", again, b.requests)
	}
	// The same image: nothing to write, and no network.
	if err := b.settle(); err != nil || b.restarts != 0 || b.requests != 0 {
		t.Fatal(err, b.restarts, b.requests)
	}
	if _, err := os.Stat(b.image.RecordPath); !os.IsNotExist(err) {
		t.Fatal("a record without an image to write", err)
	}
	b.requireInstalledSame(installed)
}

func (b *firstBox) requireInstalledSame(release builtRelease) {
	b.t.Helper()
	policy, err := LoadReleasePolicy(filepath.Join(b.image.Root, "release-policy.json"))
	if err != nil {
		b.t.Fatal(err)
	}
	if _, err := VerifyCoreInstalledMedia(policy, b.image.Root, b.path("marker"), filepath.Join(b.image.InstallerRoot, "appliance-manifest.json")); err != nil {
		b.t.Fatal(err)
	}
}

func TestFirstChoiceWaitsAndWritesNothing(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	older := buildRelease(t, "0.10.9", "0.10.9-dev.3", 400)
	b := newFirstBox(t, installed)
	before := b.snapshot("state")
	wait := func(name, reason string, slower bool, words string) {
		t.Helper()
		_, err := b.choice().Select(context.Background())
		var waiting *FirstWait
		if !errors.As(err, &waiting) || waiting.Reason != reason || waiting.Slower != slower || !strings.Contains(waiting.Detail, words) {
			t.Fatalf("%s: %v", name, err)
		}
		if after := b.snapshot("state"); !reflect.DeepEqual(before, after) {
			t.Fatalf("%s: something was written", name)
		}
	}
	wait("no index", FirstWaitReleaseServer, false, "doesn't answer")
	b.publish(installed)
	for _, code := range []int{403, 429} {
		b.status = code
		wait(fmt.Sprint(code), FirstWaitReleaseServer, true, "busy")
	}
	b.status = 502
	wait("502", FirstWaitReleaseServer, false, "doesn't answer")
	b.status = 0
	b.publish(older)
	wait("older release", FirstWaitNewerInstaller, false, "This installer holds YouEye 0.11 Dev 5, but the Stable channel of https://forge.example/owner/YouEye offers 0.10.9. Install again and choose the channel it came from, or leave the box on: it goes on when the channel has caught up.")
	newReader := buildRelease(t, "0.13.0", "0.13.0-dev.1", 700)
	newReader.release.MinimumReader = releasecache.CoreReleaseReader + 1
	newReader.doc, _ = json.Marshal(newReader.release)
	newReader.digest = checksum(newReader.doc)
	b.publish(newReader)
	wait("newer reader", FirstWaitOldInstaller, false, "Download the current installer")
	b.publish(buildRelease(t, "0.12.0", "0.12.0-dev.1", 600))
	if chosen := b.choose(); chosen.Version != "0.12.0" {
		t.Fatal(chosen)
	}
}

// The same image version built again is another image: it is not newer.
func TestFirstChoiceRefusesTheSameVersionBuiltAgain(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	again := buildRelease(t, "0.11.0", "0.11.0-dev.5", 501)
	again.manifest = append(bytes.TrimSpace(again.manifest), '\n')
	for i := range again.release.Members {
		if member := &again.release.Members[i]; member.Role == "appliance" {
			member.Artifact.SHA256, member.Artifact.SizeBytes = checksum(again.manifest), int64(len(again.manifest))
			again.files[member.Artifact.Name] = again.manifest
		}
	}
	again.doc, _ = json.Marshal(again.release)
	again.digest = checksum(again.doc)
	b := newFirstBox(t, installed)
	b.publish(again)
	_, err := b.choice().Select(context.Background())
	var waiting *FirstWait
	if !errors.As(err, &waiting) || waiting.Reason != FirstWaitNewerInstaller {
		t.Fatal(err)
	}
}

func (b *firstBox) snapshot(root string) map[string]string {
	files := map[string]string{}
	_ = filepath.Walk(b.path(root), func(path string, info os.FileInfo, err error) error {
		if err == nil && info.Mode().IsRegular() {
			raw, _ := os.ReadFile(path)
			files[path] = checksum(raw)
		}
		return nil
	})
	return files
}

// Cut off after each of its writes, a choice ends in one valid choice.
func TestFirstChoiceCutOffIsFinished(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	policyPath := "state/bootstrap/release-policy.json"

	// After the download base: nothing is chosen yet, the next head counts.
	b := newFirstBox(t, installed)
	if err := RecordDownloadBase(installed.release.Tag, "https://mirror.example/files"); err != nil {
		t.Fatal(err)
	}
	b.publish(newer)
	if chosen := b.choose(); chosen.ManifestSHA256 != newer.digest {
		t.Fatal(chosen)
	}

	// After the document: that document is the choice, without the network.
	b = newFirstBox(t, installed)
	b.publish(newer)
	if err := os.WriteFile(b.path("state/bootstrap/core-release.json"), installed.doc, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadReleasePolicy(b.path(policyPath)); err == nil {
		t.Fatal("a policy without a digest was accepted beside a recorded release")
	}
	if chosen := b.choose(); !chosen.Changed || chosen.ManifestSHA256 != installed.digest || b.requests != 0 {
		t.Fatal(chosen, b.requests)
	}
	b.requireInstalledSame(installed)
}

func TestPolicyWithoutAReleaseOnlyBeforeOneIsInstalled(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	for _, record := range []string{"state/core-update/committed.json", "state/first-deploy/complete"} {
		b := newFirstBox(t, installed)
		b.publish(installed)
		path := b.path("state/bootstrap/release-policy.json")
		policy, err := LoadReleasePolicy(path)
		if err != nil || policy.Chosen() {
			t.Fatal(policy, err)
		}
		if _, _, err := ReadCoreSelection(b.image.Root); !errors.Is(err, ErrReleaseNotChosen) {
			t.Fatal(err)
		}
		if err := atomicWrite(b.path(record), []byte("{}\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadReleasePolicy(path); err == nil {
			t.Fatal(record, "accepted without a digest")
		}
		if _, err := b.choice().Select(context.Background()); err == nil {
			t.Fatal(record, "a release was chosen again")
		}
		if err := SaveReleasePolicy(path, policy); err == nil {
			t.Fatal(record, "saved without a digest")
		}
	}
}

func TestFirstImageBringsAnOlderInstallerAlong(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	for _, start := range []string{"A", "B"} {
		t.Run("from "+start, func(t *testing.T) {
			b := newFirstBox(t, installed)
			b.publish(newer)
			b.choose()
			// Three unfinished starts can already have moved the box to slot B.
			b.standard = start
			b.start()
			if err := b.settle(); err != nil {
				t.Fatal(err)
			}
			if b.restarts != 1 || b.slot == start {
				t.Fatal("restarts", b.restarts, "slot", b.slot)
			}
			b.requireInstalled(newer)
			if left := b.image.cachedBytes(); left > int64(len(newer.manifest))+100 {
				t.Fatal("the image's files stay on the drive", left)
			}
			writes := b.writes
			b.requests = 0
			b.start()
			if err := b.settle(); err != nil || b.requests != 0 {
				t.Fatal(err, b.requests)
			}
			if b.writes != writes+1 { // the default entry, at every start
				t.Fatal("a finished image was written again")
			}
		})
	}
}

// The power goes before each write in turn: the box always starts, and always
// ends the same.
func TestFirstImageSurvivesAPowerCutAtEveryWrite(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	for cut := 1; ; cut++ {
		b := newFirstBox(t, installed)
		b.publish(newer)
		b.choose()
		b.writes, b.cutAt = 0, cut
		if err := b.settle(); err != nil {
			t.Fatalf("cut at write %d: %v", cut, err)
		}
		if b.cutAt != 0 {
			if cut < 20 {
				t.Fatal("only", cut-1, "writes")
			}
			return
		}
		b.requireInstalled(newer)
	}
}

func TestFirstImageChangesNoSlotWhenItCannotGoOn(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	cases := map[string]struct {
		change  func(*firstBox, *builtRelease)
		waiting bool
	}{
		"wrong bytes": {change: func(b *firstBox, r *builtRelease) {
			member, _ := r.release.Member("system-b-uki")
			r.files[member.Artifact.Name] = bytes.Repeat([]byte("x"), int(member.Artifact.SizeBytes))
		}},
		"full drive": {change: func(b *firstBox, _ *builtRelease) { b.free = 1 << 20 }},
		"small slot": {change: func(b *firstBox, _ *builtRelease) {
			b.image.Manager.config.DiscoverLayout = func(string) (Layout, error) {
				return Layout{}, errors.New("System A and B must both be exactly 6 GiB")
			}
		}},
		"small Recovery": {change: func(b *firstBox, _ *builtRelease) {
			b.image.Manager.config.DiscoverLayout = func(active string) (Layout, error) {
				layout, err := b.layout(active)
				layout.Recovery.Size = 4
				return layout, err
			}
		}},
		"no answer": {waiting: true, change: func(b *firstBox, r *builtRelease) {
			member, _ := r.release.Member("internal-recovery")
			delete(r.files, member.Artifact.Name)
		}},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
			b := newFirstBox(t, installed)
			test.change(b, &newer)
			b.publish(newer)
			b.choose()
			slots := []string{string(b.read("slot-a")), string(b.read("slot-b")), string(b.read("recovery"))}
			efi := b.snapshot("efi")
			err := b.settle()
			var waiting *FirstWait
			if err == nil || errors.As(err, &waiting) != test.waiting {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(slots, []string{string(b.read("slot-a")), string(b.read("slot-b")), string(b.read("recovery"))}) || !reflect.DeepEqual(efi, b.snapshot("efi")) || b.restarts != 0 {
				t.Fatal("a slot, Recovery or a boot file changed")
			}
			if name == "wrong bytes" {
				if parts, _ := filepath.Glob(b.path("data/cache/blobs/*.part")); len(parts) != 0 {
					t.Fatal("the wrong bytes stay and would be continued", parts)
				}
			}
		})
	}
}

func TestFirstImageThatNeverStartsStopsAfterThreeTrials(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	b := newFirstBox(t, installed)
	b.publish(newer)
	b.choose()
	b.refuse = "B"
	err := b.settle()
	if !errors.Is(err, ErrFirstImageFailed) || !strings.Contains(err.Error(), "YouEye 0.12 was written") || b.restarts != 3 || b.slot != "A" {
		t.Fatal(err, b.restarts, b.slot)
	}
	b.start()
	if err := b.settle(); !errors.Is(err, ErrFirstImageFailed) || b.restarts != 3 {
		t.Fatal("tried again by itself", err, b.restarts)
	}
	b.refuse = ""
	if err := b.image.Retry(); err != nil {
		t.Fatal(err)
	}
	if err := b.settle(); err != nil {
		t.Fatal(err)
	}
	b.requireInstalled(newer)
}

// A restart that was asked for but has not happened is not a failed trial.
func TestFirstImageRestartAskedTwiceCountsOnce(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	b := newFirstBox(t, installed)
	b.publish(newer)
	b.choose()
	for range 5 {
		if result, err := b.image.Continue(context.Background()); err != nil || !result.RestartRequested {
			t.Fatal(result, err)
		}
	}
	if record, err := b.image.Record(); err != nil || record.Trials != 1 {
		t.Fatal(record, err)
	}
}

func TestFirstImageNeverTouchesAnInstalledBox(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	for _, record := range []string{"state/core-update/committed.json", "state/first-deploy/complete"} {
		b := newFirstBox(t, installed)
		b.publish(newer)
		b.choose()
		if err := atomicWrite(b.path(record), []byte("{}\n"), 0600); err != nil {
			t.Fatal(err)
		}
		before := b.snapshot("")
		if _, err := b.image.Continue(context.Background()); err == nil || !strings.Contains(err.Error(), "only with an update") {
			t.Fatal(record, err)
		}
		if !reflect.DeepEqual(before, b.snapshot("")) {
			t.Fatal(record, "something was written")
		}
	}
}

// A download that brings nothing ends, so the box looks at its network again.
func TestFirstImageDownloadThatStopsIsWaitedFor(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	b := newFirstBox(t, installed)
	b.publish(newer)
	b.choose()
	b.image.StallLimit = 50 * time.Millisecond
	b.image.Cache.Client = &http.Client{Transport: signedRedirectTransport(func(req *http.Request) (*http.Response, error) {
		<-req.Context().Done()
		return nil, req.Context().Err()
	})}
	err := b.settle()
	var waiting *FirstWait
	if !errors.As(err, &waiting) || waiting.Reason != FirstWaitReleaseServer {
		t.Fatal(err)
	}
}

// Firmware that refuses to store which slot starts stops no installation that
// needs no new image.
func TestAComputerThatKeepsNoDefaultSlotIsStillSetUp(t *testing.T) {
	b := newFirstBox(t, buildRelease(t, "0.11.0", "0.11.0-dev.5", 500))
	b.start()
	refused := func() error { return errors.New("the firmware refuses the variable") }
	works := b.image.beforeWrite
	b.image.beforeWrite = refused
	if err := b.image.Confirm(context.Background()); err != nil {
		t.Fatal(err)
	}
	b.image.beforeWrite = works
	running, slot, err := b.image.running()
	if err != nil {
		t.Fatal(err)
	}
	if err := b.image.save(FirstImageRecord{Schema: FirstImageSchema, FromSlot: otherSlot(slot), TargetSlot: slot, Phase: FirstImageTrial, ImageVersion: running.ImageVersion}); err != nil {
		t.Fatal(err)
	}
	b.image.beforeWrite = refused
	if err := b.image.Confirm(context.Background()); err == nil {
		t.Fatal("a new image counts as kept although the old one would start next")
	}
}

// The power goes between a file's last byte and its new name: the next start
// has all of it and asks for nothing more, or finds it damaged and starts over.
func TestFirstImageGoesOnFromAnyPartOfADownload(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	for _, role := range []string{"appliance", "system-root", "recovery-uki"} {
		member, _ := newer.release.Member(role)
		whole := newer.files[member.Artifact.Name]
		damaged := bytes.Clone(whole)
		damaged[len(damaged)-1] ^= 1
		for name, test := range map[string]struct {
			part   []byte
			answer int // what the server says for this file; 0 when it isn't asked
		}{
			"complete": {whole, 0}, "complete but damaged": {damaged, http.StatusOK}, "one byte short": {whole[:len(whole)-1], http.StatusPartialContent},
			"longer": {append(bytes.Clone(whole), 'x'), http.StatusOK}, "empty": {nil, http.StatusOK},
		} {
			t.Run(role+" "+name, func(t *testing.T) {
				b := newFirstBox(t, installed)
				b.publish(newer)
				b.choose()
				path, err := b.image.Cache.Path(member.Artifact)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path+".part", test.part, 0600); err != nil {
					t.Fatal(err)
				}
				b.answers = nil
				if err := b.settle(); err != nil {
					t.Fatalf("%v, answers %v", err, b.answers)
				}
				b.requireInstalled(newer)
				files, partial := 0, 0
				for _, code := range b.answers {
					switch code {
					case http.StatusOK:
						files++
					case http.StatusPartialContent:
						partial++
					default:
						t.Fatalf("answers %v", b.answers)
					}
				}
				want := map[int][2]int{0: {6, 0}, http.StatusOK: {7, 0}, http.StatusPartialContent: {6, 1}}[test.answer]
				if [2]int{files, partial} != want {
					t.Fatalf("answers %v, want %v whole and partial files", b.answers, want)
				}
			})
		}
	}
}

// Only what the server did wrong is waited out. A fault of this box counts as
// an attempt, so it ends in words and a Try again.
func TestFirstImageWaitsOnlyForTheServer(t *testing.T) {
	installed := buildRelease(t, "0.11.0", "0.11.0-dev.5", 500)
	newer := buildRelease(t, "0.12.0", "0.12.0-dev.1", 600)
	member, _ := newer.release.Member("system-root")
	source := "https://mirror.example/files/" + newer.release.Tag + "/" + member.Artifact.Name
	for name, test := range map[string]struct {
		harm   func(b *firstBox, path string)
		waits  bool
		slower bool
	}{
		"server error":          {func(b *firstBox, _ string) { b.status = 502 }, true, false},
		"rate limit":            {func(b *firstBox, _ string) { b.status = 429 }, true, true},
		"missing file":          {func(b *firstBox, _ string) { delete(b.served, source) }, true, false},
		"half a file":           {func(b *firstBox, _ string) { b.served[source] = b.served[source][:10] }, true, false},
		"too long a file":       {func(b *firstBox, _ string) { b.served[source] = append(bytes.Clone(b.served[source]), 'x') }, true, false},
		"other bytes":           {func(b *firstBox, _ string) { b.served[source] = bytes.Repeat([]byte("x"), len(b.served[source])) }, false, false},
		"unsafe cache file":     {func(b *firstBox, path string) { _ = os.WriteFile(path, nil, 0600); _ = os.Chmod(path, 0666) }, false, false},
		"no place for the file": {func(b *firstBox, path string) { _ = os.MkdirAll(path+".part", 0700) }, false, false},
	} {
		t.Run(name, func(t *testing.T) {
			b := newFirstBox(t, installed)
			b.publish(newer)
			b.choose()
			path, err := b.image.Cache.Path(member.Artifact)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			test.harm(b, path)
			err = b.settle()
			var waiting *FirstWait
			if err == nil || errors.As(err, &waiting) != test.waits || (test.waits && waiting.Slower != test.slower) {
				t.Fatalf("waits %v: %v", waiting != nil, err)
			}
		})
	}
}
