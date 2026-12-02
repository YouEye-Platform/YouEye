package installer

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

func testAuthorizedKey(t *testing.T) string {
	t.Helper()
	public, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ssh.NewPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))) + " example@box.example"
}

// Every stage the installer runs has a title and a line in words: no stage id,
// no command, nothing redacted.
func TestApplianceStageTitlesCoverEveryStage(t *testing.T) {
	stages := append([]applianceWriteStage(nil), applianceInstallStageOrder...)
	for _, operation := range applianceWriteOperations(applianceInstallPlan{}) {
		stages = append(stages, operation.Stage)
	}
	for _, stage := range stages {
		words, ok := applianceStageTexts[stage]
		if !ok {
			t.Errorf("stage %s has no words", stage)
			continue
		}
		for _, text := range []string{words.Title, words.Detail} {
			if strings.TrimSpace(text) == "" || strings.Contains(text, "-") || strings.Contains(text, "[redacted") || strings.Contains(text, string(stage)) {
				t.Errorf("stage %s shows %q", stage, text)
			}
		}
	}
	if len(applianceStageTexts) != len(applianceInstallStageOrder) {
		t.Errorf("%d stage texts for %d stages", len(applianceStageTexts), len(applianceInstallStageOrder))
	}
	if words := applianceStageWords("future-stage"); words.Title == "" || strings.Contains(words.Title, "future") {
		t.Errorf("an unknown stage shows %+v", words)
	}
}

// A whole installation sends only words to the screens; the commands travel
// separately, for the log.
func TestApplianceInstallProgressIsWordsAndCommandsGoToTheLog(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	runner := &resumeExecutionRunner{journal: applianceInstallJournal{
		Schema: applianceInstallJournalSchema, Operation: "erase-install", TransactionID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		ManifestSHA256: bundle.manifestSHA, ImageVersion: "0.6.0-dev.1", Stage: stageVerifyInstall,
		TargetDisk: "/dev/vda", TargetSerial: "TARGET",
	}}
	answer := applianceAnswer{
		Schema: applianceAnswerSchema, Operation: "erase-install", EraseConfirmed: true,
		TransactionID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", TargetSerial: "TARGET",
		Network: applianceAnswerNetwork{Mode: "dhcp"}, ReleasePolicy: defaultApplianceReleasePolicy(), ConsoleAccess: defaultConsoleAccessPolicy(),
		AuthorizedKeys: []string{testAuthorizedKey(t)},
	}
	raw, err := json.Marshal(answer)
	if err != nil {
		t.Fatal(err)
	}
	answerPath := t.TempDir() + "/appliance-answer.json"
	if err := os.WriteFile(answerPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := installConfig{ApplianceAnswerPath: answerPath}
	bundle.apply(&cfg)
	ch := make(chan engineMsg, 512)
	installApplianceWithRunner(cfg, ch, runner)
	close(ch)
	stageIDs := map[string]bool{}
	for _, stage := range applianceInstallStageOrder {
		stageIDs[string(stage)] = true
	}
	titles := map[string]bool{}
	commands := 0
	var final engineMsg
	for message := range ch {
		final = message
		if stageIDs[message.StepName] {
			t.Errorf("the screen shows the stage id %q", message.StepName)
		}
		for _, shown := range []string{message.StepName, message.LogLine} {
			for _, internal := range []string{"[redacted", "sgdisk", "mkfs", "bootctl", "ssh-ed25519", "/dev/vda ->", "manifest "} {
				if strings.Contains(shown, internal) {
					t.Errorf("the screen shows %q", shown)
				}
			}
		}
		if message.Command != "" {
			commands++
			if strings.Contains(message.Command, "ssh-ed25519") {
				t.Errorf("the log shows script arguments: %q", message.Command)
			}
		}
		titles[message.StepName] = true
	}
	if final.Err != nil || !final.Done {
		t.Fatalf("installation did not finish: %+v", final)
	}
	if commands == 0 {
		t.Fatal("no command reached the log")
	}
	for _, want := range []string{"Checking the installation files", "Creating partitions", "Writing System A", "Installing the boot loader", "Checking the installation", "Install complete"} {
		if !titles[want] {
			t.Errorf("the screens never showed %q (got %v)", want, titles)
		}
	}
}

// The graphical installer's log names each command; its progress events do not.
func TestServeLogsCommandsButShowsWords(t *testing.T) {
	var log bytes.Buffer
	server := newInstallerServer(installConfig{}, &recordingRunner{}, &log)
	install := &serveInstall{changed: make(chan struct{})}
	server.install = install
	engine := make(chan engineMsg, 4)
	engine <- engineMsg{StepName: "Writing System A", LogLine: "Copying YouEye to the drive and checking the copy", Command: "dd if=/root.img of=/dev/vda3", Percent: 0.78}
	engine <- engineMsg{Done: true, Percent: 1}
	close(engine)
	server.follow(install, engine)
	if got := install.events[0]; got.Stage != "Writing System A" || got.Detail != "Copying YouEye to the drive and checking the copy" {
		t.Fatalf("event = %+v", got)
	}
	if !strings.Contains(log.String(), "[ 78%] Writing System A: dd if=/root.img of=/dev/vda3") {
		t.Fatalf("log = %q", log.String())
	}
	if !strings.Contains(log.String(), "Remove the USB stick or press Enter: the machine turns off.") {
		t.Fatalf("log = %q", log.String())
	}
}

func TestDescribeDiskContents(t *testing.T) {
	cases := []struct {
		name       string
		signatures []string
		want       []string
	}{
		{"empty", nil, nil},
		{"blank strings", []string{" ", ""}, nil},
		{"YouEye", []string{
			"partition:YE-ESP", "fstype:vfat", "label:YE-ESP", "partition:sda2", "partition:sda3", "fstype:erofs",
			"partition:sda4", "partition:YE-STATE", "fstype:ext4", "label:YE-STATE", "partition:youeye", "fstype:zfs_member", "label:youeye",
		}, []string{"a YouEye installation"}},
		{"Windows", []string{
			"partition:SYSTEM", "fstype:vfat", "label:SYSTEM", "partition:sda2", "partition:sda3", "fstype:ntfs",
			"partition:Recovery", "fstype:ntfs", "label:Recovery",
		}, []string{`a FAT file system labelled "SYSTEM"`, "Windows (NTFS)", `Windows (NTFS) labelled "Recovery"`, "4 partitions"}},
		{"ext4 partition", []string{"partition:sdb1", "fstype:ext4"}, []string{"a Linux file system (ext4)", "1 partition"}},
		{"whole-disk file system", []string{"fstype:ext4", "label:backup"}, []string{`a Linux file system (ext4) labelled "backup"`}},
		{"empty partitions", []string{"partition:sdb1", "partition:sdb2"}, []string{"2 partitions"}},
		{"unknown kind", []string{"fstype:weirdfs"}, []string{"a weirdfs file system"}},
		{"label only", []string{"label:DATA"}, []string{`a file system labelled "DATA"`}},
		{"unparsed signature", []string{"something"}, []string{"data of an unknown kind"}},
	}
	for _, c := range cases {
		got := describeDiskContents(c.signatures)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
		if (len(got) > 0) != (len(nonBlankSignatures(c.signatures)) > 0) {
			t.Errorf("%s: a drive that is not blank must say so, and only then (got %q)", c.name, got)
		}
	}
}

// The drive cards show words; the blank-drive checks keep the signatures.
func TestDriveCardsShowContentsInWords(t *testing.T) {
	disk := applianceDisk{Path: "/dev/sdb", Model: "Disk", Serial: "S", SizeBytes: 64 * applianceGiB, Signatures: []string{"partition:sdb1", "fstype:ntfs"}}
	wizard := applianceWizardModel{disks: []applianceDisk{disk}}
	view := wizard.diskListView(0)
	if !strings.Contains(view, "On this drive: Windows (NTFS), 1 partition") || strings.Contains(view, "fstype:") {
		t.Fatalf("drive card = %s", view)
	}
	wizard.disks[0].Signatures = nil
	if view := wizard.diskListView(0); !strings.Contains(view, "Empty drive") {
		t.Fatalf("empty drive card = %s", view)
	}
}
