package installer

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/youeye-platform/YouEye/releasecache"
)

const testOfflineCP = "https://forge.example.test/owner/YouEye/releases/download/" + testFixtureTag + "/cp-standalone.tar"

func offlineTestDigest(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// offlineCoreFor is the shared fixture release document, changed so that the
// test ISO (writeTestApplianceBundle) is its own media.
func offlineCoreFor(t *testing.T, media verifiedApplianceBundle) []byte {
	t.Helper()
	raw, _ := fixtureCoreRelease(t)
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	manifest, err := os.ReadFile(filepath.Join(filepath.Dir(media.Assets["system-root"].Path), "appliance-manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range doc["members"].([]any) {
		member := m.(map[string]any)
		artifact := member["artifact"].(map[string]any)
		role := member["role"].(string)
		if role == "appliance" {
			artifact["sha256"], artifact["size_bytes"] = media.ManifestSHA256, len(manifest)
			member["source_tree"] = media.Manifest.SourceTree
		}
		if asset, ok := media.Assets[role]; ok {
			artifact["sha256"], artifact["size_bytes"] = asset.Manifest.SHA256, asset.Manifest.SizeBytes
		}
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// writeOfflineBundle writes an offline installer's /offline folder for media.
func writeOfflineBundle(t *testing.T, media verifiedApplianceBundle, mutate func(*releasecache.OfflineBundle)) string {
	t.Helper()
	dir := t.TempDir()
	core := offlineCoreFor(t, media)
	release, digest, err := releasecache.ParseCoreRelease(core)
	if err != nil {
		t.Fatal(err)
	}
	objects := map[string][]byte{testOfflineCP: []byte("control panel image")}
	index := releasecache.Index{Schema: "youeye.release-cache.v1", Objects: map[string]releasecache.Object{}}
	var total int64
	for source, body := range objects {
		d := offlineTestDigest(body)
		index.Objects[source] = releasecache.Object{SHA256: d, Bytes: int64(len(body))}
		total += int64(len(body))
		path := filepath.Join(dir, "release-cache", "objects", releasecache.MediaObjectPath(d))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o444); err != nil {
			t.Fatal(err)
		}
	}
	rawIndex, _ := json.Marshal(index)
	if err := os.WriteFile(filepath.Join(dir, "release-cache", "index.json"), rawIndex, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "core-release.json"), core, 0o444); err != nil {
		t.Fatal(err)
	}
	bundle := releasecache.OfflineBundle{
		Schema: releasecache.OfflineBundleSchema, Repository: testForgeRepository, Channel: "beta",
		YouEye:             releasecache.ChannelEntry{Repository: testForgeRepository, Tag: release.Tag, Version: release.Version, Document: "core-release.json", SHA256: digest},
		ReleaseCacheSHA256: offlineTestDigest(rawIndex), Bytes: total,
	}
	if mutate != nil {
		mutate(&bundle)
	}
	rawBundle, _ := json.Marshal(bundle)
	if err := os.WriteFile(filepath.Join(dir, "bundle.json"), rawBundle, 0o444); err != nil {
		t.Fatal(err)
	}
	return dir
}

func verifiedTestMedia(t *testing.T) (testApplianceBundle, verifiedApplianceBundle) {
	t.Helper()
	files := writeTestApplianceBundle(t)
	media, err := verifyApplianceBundle(files.manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	return files, media
}

// noNetwork fails the test on any request: an offline installer never asks.
func noNetwork(t *testing.T) *http.Client {
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Errorf("the offline installer reached %s", r.URL)
		return nil, errors.New("no network")
	})}
}

func TestOfflineInstallerUsesItsOwnReleaseWithoutTheNetwork(t *testing.T) {
	_, media := verifiedTestMedia(t)
	offline, err := readOfflineRelease(writeOfflineBundle(t, media, nil), media)
	if err != nil || offline == nil {
		t.Fatal("offline release not read:", err)
	}
	// Whatever the screen chose, the bundle's release, source and channel.
	input := applianceInstallInput{Operation: "erase-install", ReleasePolicy: defaultApplianceReleasePolicy(), AnswerPath: "/original/answer.json", Offline: offline}
	prepared, err := prepareCoreInstallInput(t.Context(), input, media, noNetwork(t), true)
	if err != nil {
		t.Fatal(err)
	}
	if prepared.CoreRelease == nil || prepared.CoreRelease.ManifestSHA256 != offline.digest || prepared.ReleasePolicy.Channel != "beta" ||
		prepared.ReleasePolicy.Repository != testForgeRepository || prepared.ReleasePolicy.CoreManifestSHA256 != offline.digest || prepared.AnswerPath != "" || prepared.Offline != offline {
		t.Fatalf("offline selection not used: %+v", prepared)
	}
	// Seed installs (no core selection required) take it too.
	if prepared, err := prepareCoreInstallInput(t.Context(), input, media, noNetwork(t), false); err != nil || prepared.CoreRelease == nil {
		t.Fatal("seed install ignored the offline release:", err)
	}
	// An answer that froze the same release keeps the offline files; one
	// naming another release goes online as an ordinary installer.
	same := input
	same.CoreRelease, same.ReleasePolicy = offline.selection(), offline.policy()
	if prepared, err := prepareCoreInstallInput(t.Context(), same, media, noNetwork(t), true); err != nil || prepared.Offline == nil {
		t.Fatal("the same frozen release lost the offline files:", err)
	}
	other := same
	other.CoreRelease = &coreAnswerSelection{ManifestBase64: same.CoreRelease.ManifestBase64, ManifestSHA256: strings.Repeat("f", 64)}
	if prepared, _ := prepareCoreInstallInput(t.Context(), other, media, noNetwork(t), true); prepared.Offline != nil {
		t.Fatal("another release kept the offline files")
	}
	resume := input
	resume.Operation = "resume"
	if prepared, err := prepareCoreInstallInput(t.Context(), resume, media, noNetwork(t), true); err == nil || prepared.Offline != nil {
		t.Fatal("a resume without its retained selection took the offline release")
	}
	if err := verifyOfflineFiles(offline); err != nil {
		t.Fatal(err)
	}
}

func TestOrdinaryInstallerHasNoOfflineRelease(t *testing.T) {
	_, media := verifiedTestMedia(t)
	for _, dir := range []string{"", t.TempDir(), filepath.Join(t.TempDir(), "missing")} {
		if offline, err := readOfflineRelease(dir, media); offline != nil || err != nil {
			t.Fatalf("%q: %v %v", dir, offline, err)
		}
	}
}

func TestDamagedOfflineFilesStopTheInstaller(t *testing.T) {
	_, media := verifiedTestMedia(t)
	cases := map[string]func(t *testing.T) string{
		"another document": func(t *testing.T) string {
			dir := writeOfflineBundle(t, media, nil)
			path := filepath.Join(dir, "core-release.json")
			os.Chmod(path, 0o644)
			raw, _ := os.ReadFile(path)
			os.WriteFile(path, append(raw, ' '), 0o444)
			return dir
		},
		"another release named": func(t *testing.T) string {
			return writeOfflineBundle(t, media, func(b *releasecache.OfflineBundle) { b.YouEye.Tag = "youeye-v9.9.9" })
		},
		"another ISO's release": func(t *testing.T) string {
			other := media
			other.ManifestSHA256 = strings.Repeat("e", 64)
			return writeOfflineBundle(t, other, nil)
		},
		"an unreadable description": func(t *testing.T) string {
			dir := t.TempDir()
			os.WriteFile(filepath.Join(dir, "bundle.json"), []byte("{"), 0o444)
			return dir
		},
	}
	for name, write := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := readOfflineRelease(write(t), media)
			if err == nil || !strings.HasPrefix(err.Error(), "The offline files on this installer are damaged") || !strings.Contains(err.Error(), "Nothing on any drive was changed") {
				t.Fatalf("err = %v", err)
			}
		})
	}
	t.Run("a changed object", func(t *testing.T) {
		dir := writeOfflineBundle(t, media, nil)
		offline, err := readOfflineRelease(dir, media)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "release-cache", "objects", releasecache.MediaObjectPath(offlineTestDigest([]byte("control panel image"))))
		os.Chmod(path, 0o644)
		os.WriteFile(path, []byte("control panel imagX"), 0o444)
		if err := verifyOfflineFiles(offline); err == nil || !strings.Contains(err.Error(), "damaged") {
			t.Fatalf("err = %v", err)
		}
	})
}

// A whole installation from an offline installer: no network, the files
// checked before the drive is touched, and copied to State.
func TestOfflineInstallCopiesTheFilesToState(t *testing.T) {
	files, media := verifiedTestMedia(t)
	dir := writeOfflineBundle(t, media, nil)
	runner := &applianceExecutionRunner{}
	cfg := installConfig{ApplianceSeedPath: writeTestSeed(t, files.manifestSHA, "TARGET"), OfflineDir: dir}
	files.apply(&cfg)
	ch := make(chan engineMsg, 512)
	installApplianceWithRunner(cfg, ch, runner)
	close(ch)
	var final engineMsg
	checked, copied := -1, -1
	steps := 0
	for msg := range ch {
		final = msg
		steps++
		if msg.StepName == "Checking the offline files" && checked < 0 {
			checked = steps
		}
		if msg.StepName == applianceStageTexts[stageCopyOfflineFiles].Title && copied < 0 {
			copied = steps
		}
	}
	if final.Err != nil || !final.Done {
		t.Fatalf("unexpected final message: %+v", final)
	}
	if checked < 0 || copied < 0 || checked > copied {
		t.Fatalf("offline files checked at %d, copied at %d", checked, copied)
	}
	copyCall, partition := -1, -1
	for i, call := range runner.calls {
		if strings.Contains(call, "youeye-offline-copy "+dir+" "+stateMount) {
			copyCall = i
		}
		if strings.HasPrefix(call, "sgdisk --zap-all") {
			partition = i
		}
	}
	if copyCall < 0 || partition < 0 || copyCall < partition {
		t.Fatalf("copy at %d, partition at %d: %v", copyCall, partition, runner.calls)
	}
	// The answer saved for the box names the bundle's release and channel.
	for _, call := range runner.calls {
		if strings.Contains(call, "youeye-retain-core-selection") {
			return
		}
	}
	t.Fatal("the selection was not retained")
}

func TestOrdinaryInstallCopiesNoOfflineFiles(t *testing.T) {
	files, _ := verifiedTestMedia(t)
	runner := &applianceExecutionRunner{}
	cfg := installConfig{ApplianceSeedPath: writeTestSeed(t, files.manifestSHA, "TARGET"), OfflineDir: t.TempDir()}
	files.apply(&cfg)
	ch := make(chan engineMsg, 512)
	installApplianceWithRunner(cfg, ch, runner)
	close(ch)
	var final engineMsg
	for msg := range ch {
		final = msg
		if msg.StepName == "Checking the offline files" || msg.StepName == applianceStageTexts[stageCopyOfflineFiles].Title {
			t.Fatalf("an ordinary installer showed %q", msg.StepName)
		}
	}
	if final.Err != nil || !final.Done {
		t.Fatalf("unexpected final message: %+v", final)
	}
	for _, call := range runner.calls {
		if strings.Contains(call, "youeye-offline-copy") {
			t.Fatal("an ordinary installer copied offline files")
		}
	}
}

func TestOfflineResumeChecksTheCopiedFiles(t *testing.T) {
	for _, offline := range []string{"", "/run/youeye-appliance/offline"} {
		plan, err := planApplianceInstall(applianceDisk{Path: "/dev/vda", Serial: "target", SizeBytes: 128 * applianceGiB}, validApplianceArtifacts(6*applianceGiB))
		if err != nil {
			t.Fatal(err)
		}
		assets := validCommandAssets()
		assets.OfflineDir = offline
		commands, err := applianceCommandPlan(plan, assets)
		if err != nil {
			t.Fatal(err)
		}
		resume, err := applianceResumeCommandPlan(commands, stageCopyOfflineFiles, plan, assets)
		if err != nil {
			t.Fatal(err)
		}
		checks := 0
		for _, command := range resume {
			if command.Name == "test" && len(command.Args) == 2 && command.Args[1] == stateMount+"/offline/bundle.json" {
				checks++
			}
			if command.Stage == stageCopyOfflineFiles {
				t.Fatal("a finished copy runs again")
			}
		}
		if (offline != "") != (checks == 1) {
			t.Fatalf("offline %q: %d checks of the copied files", offline, checks)
		}
		resume, _ = applianceResumeCommandPlan(commands, stageInitializeState, plan, assets)
		copies := 0
		for _, command := range resume {
			if command.Stage == stageCopyOfflineFiles && slices.Contains(command.Args, "youeye-offline-copy") {
				copies++
			}
		}
		if (offline != "") != (copies == 1) {
			t.Fatalf("offline %q: %d copies after an interrupted copy", offline, copies)
		}
	}
}

// The copy script itself, on real files: objects by digest, checked, one
// rename; a damaged object leaves no offline folder behind.
func TestOfflineCopyScript(t *testing.T) {
	for _, tool := range []string{"jq", "sha256sum", "df"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is not installed")
		}
	}
	_, media := verifiedTestMedia(t)
	runArgs := func(args []string, reserve ...string) (string, error) {
		state := t.TempDir()
		args[4] = state // after "-c", the script, its name and the source
		if len(reserve) == 1 {
			args[5] = reserve[0]
		}
		out, err := exec.Command("sh", args...).CombinedOutput()
		if err != nil {
			err = errors.Join(err, errors.New(string(out)))
		}
		return state, err
	}
	run := func(source string, reserve ...string) (string, error) {
		return runArgs(offlineCopyArgs(source), reserve...)
	}
	source := writeOfflineBundle(t, media, nil)
	state, err := run(source)
	target := filepath.Join(state, "offline")
	if _, statErr := os.Stat(filepath.Join(target, "bundle.json")); statErr != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(state, "offline.partial")); !os.IsNotExist(err) {
		t.Fatal("the partial copy was left")
	}
	// What was copied is a release cache the box can read.
	f, n, err := releasecache.Open(filepath.Join(target, "release-cache"), testOfflineCP)
	if err != nil || n != int64(len("control panel image")) {
		t.Fatal("copied cache unreadable:", err)
	}
	f.Close()
	if _, err := releasecache.LoadOfflineBundle(target); err != nil {
		t.Fatal(err)
	}

	// A State without room for the bundle and the reserve is refused before
	// anything is written.
	state, err = run(source, "9223372036854775000")
	if _, statErr := os.Stat(filepath.Join(state, "offline.partial")); !os.IsNotExist(statErr) || err == nil || !strings.Contains(err.Error(), "settings area has") {
		t.Fatal("a full State was not refused:", err)
	}

	// The boot files written after the copy count too: with room for the
	// bundle and the reserve only, a big boot file makes it not fit.
	bundleBytes := func(source string) int64 {
		b, err := releasecache.LoadOfflineBundle(source)
		if err != nil {
			t.Fatal(err)
		}
		return b.Bytes
	}
	free := func(dir string) int64 {
		out, err := exec.Command("df", "-B1", "--output=avail", dir).Output()
		if err != nil {
			t.Fatal(err)
		}
		fields := strings.Fields(string(out))
		n, err := strconv.ParseInt(fields[len(fields)-1], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	boot := filepath.Join(t.TempDir(), "system-a.efi")
	if err := os.WriteFile(boot, make([]byte, 1<<20), 0o644); err != nil {
		t.Fatal(err)
	}
	// Leave 512 KiB of slack: less than the boot file, more than the free space moves meanwhile.
	reserve := strconv.FormatInt(free(t.TempDir())-bundleBytes(source)-(512<<10), 10)
	if _, err := runArgs(offlineCopyArgs(source), reserve); err != nil {
		t.Fatal("without boot files it should fit:", err)
	}
	if state, err := runArgs(offlineCopyArgs(source, boot), reserve); err == nil || !strings.Contains(err.Error(), "settings area has") {
		t.Fatal("the boot files were not counted:", err)
	} else if _, statErr := os.Stat(filepath.Join(state, "offline")); !os.IsNotExist(statErr) {
		t.Fatal("a copy that does not fit was written")
	}

	// The check alone writes nothing, and passes or refuses as the copy would.
	if state, err := runArgs(offlineSpaceCheckArgs(source, boot)); err != nil {
		t.Fatal(err)
	} else if entries, _ := os.ReadDir(state); len(entries) != 0 {
		t.Fatal("the check wrote", entries)
	}
	if _, err := runArgs(offlineSpaceCheckArgs(source), "9223372036854775000"); err == nil || !strings.Contains(err.Error(), "settings area has") {
		t.Fatal("the check passed a full State:", err)
	}

	broken := writeOfflineBundle(t, media, nil)
	path := filepath.Join(broken, "release-cache", "objects", releasecache.MediaObjectPath(offlineTestDigest([]byte("control panel image"))))
	os.Chmod(path, 0o644)
	os.WriteFile(path, []byte("control panel imagX"), 0o444)
	state, err = run(broken)
	if _, statErr := os.Stat(filepath.Join(state, "offline")); !os.IsNotExist(statErr) {
		t.Fatal("a damaged copy became the offline folder:", err)
	}
}

func TestOfflineWizardOffersNoReleaseChoice(t *testing.T) {
	_, media := verifiedTestMedia(t)
	offline, err := readOfflineRelease(writeOfflineBundle(t, media, nil), media)
	if err != nil {
		t.Fatal(err)
	}
	w := newApplianceWizardModel(installConfig{}, &applianceExecutionRunner{})
	w.bundle, w.offline = media, offline
	w.disks = []applianceDisk{{Path: "/dev/vda", Serial: "TARGET", SizeBytes: 128 << 30}}
	w.targetCur = 0
	w, _ = w.openOptions()
	if w.optionCur != 1 {
		t.Fatalf("the cursor is on row %d", w.optionCur)
	}
	w, _ = w.Update(tea.KeyMsg{Type: tea.KeyUp})
	if w, _ = w.Update(tea.KeyMsg{Type: tea.KeyEnter}); w.stage != applianceWizardSSH {
		t.Fatalf("Software can be opened: stage %v", w.stage)
	}
	view := strings.Join(strings.Fields(w.optionsView()), " ")
	if !strings.Contains(view, "YouEye "+releasecache.DisplayVersion(testFixtureVersion)+" (Beta)") || !strings.Contains(view, "without the internet") {
		t.Fatalf("release step shows %q", view)
	}
	if w.softwareSummary() != offline.title()+" · offline installer" {
		t.Fatalf("review shows %q", w.softwareSummary())
	}
	answer, err := w.answerFor(applianceChoices{Disk: "/dev/vda", Network: "dhcp", Channel: "stable"}, defaultConsoleAccessPolicy(), true, strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	if answer.ReleasePolicy != offline.policy() || answer.CoreRelease == nil || answer.CoreRelease.ManifestSHA256 != offline.digest {
		t.Fatalf("answer = %+v", answer)
	}
}

// The largest bundle packing allows fits a freshly made State with the reserve
// left: ext4 with its default 5% reserved blocks leaves about 91% of the
// partition available (3,927,859,200 bytes of a 4 GiB partition).
func TestOfflineBundleFitsState(t *testing.T) {
	available := int64(applianceStateBytes) * 91 / 100
	if releasecache.MaxOfflineBundleBytes+releasecache.OfflineStateReserve > available {
		t.Fatalf("State holds %d bytes; the largest bundle and the reserve need %d", available, releasecache.MaxOfflineBundleBytes+releasecache.OfflineStateReserve)
	}
}
