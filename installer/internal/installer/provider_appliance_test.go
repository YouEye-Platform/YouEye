package installer

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestApplianceProviderPlanOnlyCompletesWithoutDiskWrites(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	seedPath := writeTestSeed(t, bundle.manifestSHA, "TARGET")
	cfg := installConfig{
		ApplianceSeedPath:     seedPath,
		ApplianceTargetDisk:   "/dev/vda",
		ApplianceTargetDiskGB: 128,
		AppliancePlanOnly:     true,
	}
	bundle.apply(&cfg)
	var messages []engineMsg
	ch := make(chan engineMsg, 16)
	installAppliance(cfg, ch)
	close(ch)
	for msg := range ch {
		messages = append(messages, msg)
	}
	last := messages[len(messages)-1]
	if !last.Done || last.Err != nil || last.ResultIP != "appliance-plan-only" {
		t.Fatalf("unexpected final message: %+v", last)
	}
}

func TestApplianceProviderExecutesVerifiedCommandPlanWithInjectedRunner(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	seedPath := writeTestSeed(t, bundle.manifestSHA, "TARGET")
	runner := &applianceExecutionRunner{}
	cfg := installConfig{
		ApplianceSeedPath: seedPath,
	}
	bundle.apply(&cfg)
	ch := make(chan engineMsg, 256)
	installApplianceWithRunner(cfg, ch, runner)
	close(ch)
	var final engineMsg
	for msg := range ch {
		final = msg
	}
	if final.Err != nil || !final.Done || final.ResultIP != "appliance-installed" {
		t.Fatalf("unexpected final message: %+v", final)
	}
	if !containsCall(runner.calls, "sgdisk --zap-all /dev/vda") {
		t.Fatalf("system disk was not partitioned: %v", runner.calls)
	}
	if !containsCall(runner.calls, "efibootmgr --create --disk /dev/vda --part 1 --label YouEye Boot Manager --loader \\EFI\\systemd\\systemd-bootx64.efi") {
		t.Fatalf("boot activation did not run: %v", runner.calls)
	}
}

func TestApplianceProviderRejectsEffectfulExplicitDiskOverrides(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	cfg := installConfig{
		ApplianceSeedPath:   writeTestSeed(t, bundle.manifestSHA, "TARGET"),
		ApplianceTargetDisk: "/dev/vda", ApplianceTargetDiskGB: 128,
	}
	bundle.apply(&cfg)
	ch := make(chan engineMsg, 32)
	installApplianceWithRunner(cfg, ch, &recordingRunner{})
	close(ch)
	var final engineMsg
	for msg := range ch {
		final = msg
	}
	if final.Err == nil || !strings.Contains(final.Err.Error(), "plan-only") {
		t.Fatalf("expected effectful override rejection, got %+v", final)
	}
}

func TestApplianceCommandProgressRedactsShellArguments(t *testing.T) {
	command := applianceCommand{Stage: stageInitializeState, Name: "sh", Args: []string{"-c", "script", "ssh-ed25519 sensitive-public-key"}}
	detail := applianceCommandLogText(command)
	if strings.Contains(detail, "sensitive") || !strings.Contains(detail, "redacted") {
		t.Fatalf("shell progress was not redacted: %q", detail)
	}
}

func TestApplianceProviderRejectsSeedForDifferentManifest(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	cfg := installConfig{
		ApplianceSeedPath:     writeTestSeed(t, validSHA256(), "TARGET"),
		ApplianceTargetDisk:   "/dev/vda",
		ApplianceTargetDiskGB: 128,
		AppliancePlanOnly:     true,
	}
	bundle.apply(&cfg)
	ch := make(chan engineMsg, 16)
	installApplianceWithRunner(cfg, ch, &recordingRunner{})
	close(ch)
	var final engineMsg
	for msg := range ch {
		final = msg
	}
	if final.Err == nil || !strings.Contains(final.Err.Error(), "manifest identity") {
		t.Fatalf("expected manifest binding rejection, got %+v", final)
	}
}

func TestApplianceProviderRequiresVerifiedBundleBeforeInstallerInput(t *testing.T) {
	ch := make(chan engineMsg, 16)
	installAppliance(installConfig{}, ch)
	close(ch)
	var final engineMsg
	for msg := range ch {
		final = msg
	}
	if final.Err == nil || !strings.Contains(final.Err.Error(), "manifest") {
		t.Fatalf("expected verified bundle requirement error, got %+v", final)
	}
}

type testApplianceBundle struct {
	manifestPath string
	manifestSHA  string
}

type applianceExecutionRunner struct {
	calls []string
}

func (r *applianceExecutionRunner) Run(name string, args ...string) (string, error) {
	call := name + " " + strings.Join(args, " ")
	r.calls = append(r.calls, call)
	if call == "lsblk --json --bytes --output NAME,PATH,TYPE,SIZE,MODEL,SERIAL,RM,RO,MOUNTPOINTS,FSTYPE,LABEL" {
		return `{"blockdevices":[
		  {"name":"vda","path":"/dev/vda","type":"disk","size":137438953472,"model":"appliance","serial":"TARGET","rm":false,"ro":false,"mountpoints":[],"fstype":"","label":""}
		]}`, nil
	}
	return "", nil
}

func (b testApplianceBundle) apply(cfg *installConfig) {
	cfg.ApplianceManifestPath = b.manifestPath
}

func writeTestApplianceBundle(t *testing.T) testApplianceBundle {
	t.Helper()
	dir := t.TempDir()
	type testAsset struct {
		role string
		name string
		data []byte
	}
	inputs := []testAsset{
		{role: "system-root", name: "system-root.img", data: []byte("test root image\n")},
		{role: "internal-recovery", name: "internal-recovery.img", data: []byte("test recovery image\n")},
		{role: "system-a-uki", name: "system-a.efi", data: []byte("test system A UKI\n")},
		{role: "system-b-uki", name: "system-b.efi", data: []byte("test system B UKI\n")},
		{role: "recovery-uki", name: "recovery.efi", data: []byte("test recovery UKI\n")},
	}
	assets := make([]applianceManifestAsset, 0, len(inputs))
	for _, input := range inputs {
		path := filepath.Join(dir, input.name)
		if err := os.WriteFile(path, input.data, 0600); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256(input.data)
		assets = append(assets, applianceManifestAsset{
			Role: input.role, Path: input.name,
			SHA256: hex.EncodeToString(digest[:]), SizeBytes: int64(len(input.data)),
		})
	}
	manifest := applianceBundleManifest{
		Schema: applianceBundleSchema, ImageVersion: "0.6.0-dev.1", BuildID: "test-build",
		SourceTree: strings.Repeat("b", 40), Architecture: "amd64", FirmwareMode: "uefi",
		DiskLayout: applianceManifestLayout{
			Version: 1, TargetMinGiB: 32,
			ESPGiB: 1, RecoveryGiB: 4, RootSlotGiB: 6, StateGiB: 4,
		},
		StateSchemaMin: applianceStateSchema, StateSchemaMax: applianceStateSchema,
		DataSchemaMin: applianceDataSchema, DataSchemaMax: applianceDataSchema,
		KernelCompatibility: applianceKernelCompatibility, ZFSCompatibility: applianceZFSCompatibility,
		ZFSFeatureProfile: applianceZFSFeatureProfile, IncusCompatibility: applianceIncusCompatibility,
		RecoveryVersion: applianceRecoveryVersion,
		ReleaseSet: applianceManifestReleases{
			Spine:        applianceManifestComponent{Version: "0.6.0-dev.1", SourceTree: strings.Repeat("b", 40), ArtifactSHA256: validSHA256()},
			ControlPanel: applianceManifestComponent{Version: "0.6.0-dev.1", SourceTree: strings.Repeat("d", 40), ArtifactSHA256: validSHA256()},
			UI:           applianceManifestComponent{Version: "0.6.0-dev.1", SourceTree: strings.Repeat("e", 40), ArtifactSHA256: validSHA256()},
		},
		Artifacts: assets, SourceDateEpoch: 1,
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	raw = append(raw, '\n')
	manifestPath := filepath.Join(dir, "appliance-manifest.json")
	if err := os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(raw)
	return testApplianceBundle{manifestPath: manifestPath, manifestSHA: hex.EncodeToString(digest[:])}
}

func writeTestSeed(t *testing.T, manifestSHA, targetSerial string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "seed.json")
	doc := applianceSeed{
		Schema: applianceSeedSchema, RigID: "rig-test", ArtifactID: "artifact-test",
		ManifestSHA256: manifestSHA, Operation: "install", Profile: "youeye-minimum-128",
		ProfileVersion: "youeye-minimum-128/v1", ProfileDigest: "digest",
		Scenario: "blank-install", TargetSerial: targetSerial,
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(raw, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func containsCall(calls []string, want string) bool {
	for _, call := range calls {
		if call == want {
			return true
		}
	}
	return false
}

// Choices from the installer's own screens name no release and no port: the
// installation needs no internet, and the answer stays as it was written.
func TestOwnScreensInstallNeedsNoInternet(t *testing.T) {
	stubWizardAdapters(t)
	bundle := writeTestApplianceBundle(t)
	cfg := installConfig{}
	bundle.apply(&cfg)
	wizard := newApplianceWizardModel(cfg, &applianceExecutionRunner{})
	wizard.answerPath = filepath.Join(t.TempDir(), "answer.json")
	wizard, _ = wizard.Update(wizard.Init()())
	wizard.stage = applianceWizardErase
	wizard, _ = wizard.finish()
	if !wizard.done {
		t.Fatal(wizard.inputErr)
	}
	// This media asks an answer file for its release before the erase.
	marker := coreSelectionRequiredPath
	coreSelectionRequiredPath = wizard.answerPath
	t.Cleanup(func() { coreSelectionRequiredPath = marker })
	runner := &applianceExecutionRunner{}
	ch := make(chan engineMsg, 256)
	installApplianceWithRunner(wizard.config, ch, runner)
	close(ch)
	var final engineMsg
	for msg := range ch {
		final = msg
	}
	if final.Err != nil || !final.Done {
		t.Fatalf("final message: %+v", final)
	}
	found := false
	for _, call := range runner.calls {
		if strings.Contains(call, "youeye-state-init") {
			found = strings.Contains(call, " 1 enp1s0")
		}
	}
	if !found {
		t.Fatalf("the State was not told that any port will do")
	}
	raw, err := os.ReadFile(wizard.answerPath)
	if err != nil || strings.Contains(string(raw), "core_release") || strings.Contains(string(raw), "core_manifest_sha256") {
		t.Fatalf("the answer names a release: %v\n%s", err, raw)
	}
}
