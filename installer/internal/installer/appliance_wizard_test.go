package installer

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/youeye-platform/YouEye/releasecache"
)

func TestApplianceWizardCreatesValidatedAnswerFromKeyboardJourney(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	cfg := installConfig{}
	bundle.apply(&cfg)
	wizard := newApplianceWizardModel(cfg, &applianceExecutionRunner{})
	wizard.answerPath = filepath.Join(t.TempDir(), "answer.json")

	loaded, ok := wizard.Init()().(applianceWizardLoadedMsg)
	if !ok {
		t.Fatal("appliance wizard did not return its load result")
	}
	wizard, _ = wizard.Update(loaded)
	if wizard.err != nil || wizard.stage != applianceWizardTarget {
		t.Fatalf("load result = stage %v err %v", wizard.stage, wizard.err)
	}

	if view := wizard.View(); !strings.Contains(view, "Step 1 of 2") {
		t.Fatalf("drive page:\n%s", view)
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardReview {
		t.Fatalf("stage = %v, want %v: %s", wizard.stage, applianceWizardReview, wizard.inputErr)
	}
	view := wizard.View()
	for _, gone := range []string{"SSH", "Root password", "Channel", "Layout", "Source tree", "Port"} {
		if strings.Contains(view, gone) {
			t.Errorf("the review speaks of %q:\n%s", gone, view)
		}
	}
	if !strings.Contains(view, "Step 2 of 2") || !strings.Contains(view, "Stable · Official releases") || !strings.Contains(view, "Network cable") {
		t.Errorf("review:\n%s", view)
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardErase || wizard.done {
		t.Fatalf("blank target bypassed erase confirmation: stage=%v done=%v", wizard.stage, wizard.done)
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyDown})
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if !wizard.done {
		t.Fatalf("wizard did not finish: %s", wizard.inputErr)
	}

	raw, err := os.ReadFile(wizard.answerPath)
	if err != nil {
		t.Fatal(err)
	}
	answer, err := parseApplianceAnswer(raw)
	if err != nil {
		t.Fatal(err)
	}
	if answer.TargetSerial != "TARGET" || !validApplianceTransactionID(answer.TransactionID) || answer.Network.Mode != "dhcp" {
		t.Fatalf("unexpected answer: %+v", answer)
	}
	if answer.Operation != "erase-install" || !answer.EraseConfirmed {
		t.Fatalf("erase authorization missing: %+v", answer)
	}
	if answer.ConsoleAccess != defaultConsoleAccessPolicy() {
		t.Fatalf("console access must default to a locked root: %+v", answer.ConsoleAccess)
	}
	info, err := os.Stat(wizard.answerPath)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("answer mode = %o, want 600", info.Mode().Perm())
	}
}

func TestApplianceWizardSetsOptionalRootPassword(t *testing.T) {
	wizard := newApplianceWizardModel(installConfig{}, &applianceExecutionRunner{})
	wizard, _ = wizard.openOptions()
	for range 2 {
		wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyDown})
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardConsoleAccess {
		t.Fatalf("stage = %v", wizard.stage)
	}
	if view := wizard.consoleAccessView(); strings.Contains(view, "Confirm password") || !strings.Contains(view, "YouEye ID password") {
		t.Fatalf("default console access page shows password fields or misses the admin note:\n%s", view)
	}
	press := func(keys ...tea.KeyMsg) {
		for _, key := range keys {
			wizard, _ = wizard.Update(key)
		}
	}
	typeText := func(text string) {
		for _, character := range text {
			press(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{character}})
		}
	}
	press(tea.KeyMsg{Type: tea.KeyEnter}) // root password on
	press(tea.KeyMsg{Type: tea.KeyDown}, tea.KeyMsg{Type: tea.KeySpace})
	press(tea.KeyMsg{Type: tea.KeyDown})
	typeText("emergency pass")
	press(tea.KeyMsg{Type: tea.KeyDown})
	typeText("emergency pass")
	if view := wizard.consoleAccessView(); strings.Contains(view, "emergency pass") {
		t.Fatal("the root password was rendered in plain text")
	}
	if wizard.consoleInputs[0].Value() != "emergency pass" {
		t.Fatal("the space was not typed")
	}
	press(tea.KeyMsg{Type: tea.KeyDown}, tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardOptions || !strings.Contains(wizard.View(), "Set, also for SSH on the local network") {
		t.Fatalf("stage = %v, want the options: %s", wizard.stage, wizard.inputErr)
	}
	if !validYescryptHash(wizard.consolePolicy.RootPasswordHash) || !wizard.consolePolicy.PasswordSSH {
		t.Fatalf("root password and password SSH were not recorded: %+v", wizard.consolePolicy)
	}
	if wizard.consoleInputs[0].Value() != "" || wizard.consoleInputs[1].Value() != "" {
		t.Fatal("password inputs were not cleared")
	}
}

func TestApplianceWizardDefaultsToNoForUsedTargets(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	cfg := installConfig{}
	bundle.apply(&cfg)
	runner := &wizardInventoryRunner{inventory: `{"blockdevices":[
		  {"name":"vda","path":"/dev/vda","type":"disk","size":137438953472,"model":"appliance","serial":"TARGET","rm":false,"ro":false,"mountpoints":[],"fstype":"ext4","label":"OLD-YOUEYE"}
    ]}`}
	wizard := newApplianceWizardModel(cfg, runner)
	wizard.answerPath = filepath.Join(t.TempDir(), "answer.json")
	wizard, _ = wizard.Update(wizard.Init()())
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardReview {
		t.Fatalf("stage = %v, want review", wizard.stage)
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardErase || wizard.done {
		t.Fatalf("used target bypassed erase confirmation: stage=%v done=%v", wizard.stage, wizard.done)
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.done || wizard.stage != applianceWizardReview || !strings.Contains(wizard.inputErr, "cancelled") {
		t.Fatalf("default No changed a disk: stage=%v done=%v err=%q", wizard.stage, wizard.done, wizard.inputErr)
	}

	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyDown})
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if !wizard.done {
		t.Fatalf("explicit Yes was rejected: %s", wizard.inputErr)
	}
	raw, err := os.ReadFile(wizard.answerPath)
	if err != nil {
		t.Fatal(err)
	}
	answer, err := parseApplianceAnswer(raw)
	if err != nil {
		t.Fatal(err)
	}
	if answer.Operation != "erase-install" || !answer.EraseConfirmed {
		t.Fatalf("used-disk authorization missing: %+v", answer)
	}
}

func TestApplianceWizardRejectsDuplicateDiskIdentity(t *testing.T) {
	wizard := applianceWizardModel{disks: []applianceDisk{
		{Path: "/dev/vda", Serial: "DUPLICATE", SizeBytes: 64 * applianceGiB},
		{Path: "/dev/vdb", Serial: "duplicate", SizeBytes: 128 * applianceGiB},
	}}
	if err := wizard.diskCandidateError(0); err == nil || !strings.Contains(err.Error(), "duplicated") {
		t.Fatalf("expected duplicate identity rejection, got %v", err)
	}
}

func TestTopLevelInstallerStartsInstallerMediaWizard(t *testing.T) {
	model := NewWithOptions(CLIOptions{Mode: "install"})
	if model.phase != phaseInstallerWizard {
		t.Fatalf("phase = %v, want installer media wizard", model.phase)
	}
}

func TestApplianceCompleteViewSaysEnterTurnsOff(t *testing.T) {
	for offline, first := range map[bool]string{false: "The first start downloads the rest of YouEye", true: "The first start sets YouEye up and says on its screen when it is ready."} {
		view := newCompleteModel(offline).View()
		for _, text := range []string{"YouEye installed", "Remove the USB stick or press Enter:", "the machine turns off.", "Recovery system"} {
			if !strings.Contains(view, text) {
				t.Fatalf("complete view missing %q: %s", text, view)
			}
		}
		words := strings.Join(strings.Fields(strings.ReplaceAll(view, "│", " ")), " ")
		if !strings.Contains(words, first) || strings.Contains(words, "downloads") == offline {
			t.Fatalf("offline %v shows %q", offline, words)
		}
	}
}

func TestTheNetworkPageIsStableAndPortBound(t *testing.T) {
	wizard := newApplianceWizardModel(installConfig{}, &applianceExecutionRunner{})
	wizard.disks = []applianceDisk{{Path: "/dev/vda", Serial: "TARGET", SizeBytes: 64 * applianceGiB}}
	wizard.adapters = []applianceNetworkAdapter{
		{Name: "enp1s0", MAC: "02:00:00:00:00:01", Carrier: true},
		{Name: "enp2s0", MAC: "02:00:00:00:00:02"},
	}
	press := func(keys ...string) {
		for _, key := range keys {
			msg := tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(key)}
			switch key {
			case "enter":
				msg = tea.KeyMsg{Type: tea.KeyEnter}
			case "esc":
				msg = tea.KeyMsg{Type: tea.KeyEsc}
			}
			wizard, _ = wizard.Update(msg)
		}
	}
	wizard, _ = wizard.openNetwork()
	for _, size := range []tea.WindowSizeMsg{{Width: 120, Height: 40}, {Width: 72, Height: 22}, {Width: 48, Height: 14}} {
		resized, _ := wizard.Update(size)
		first, second := resized.View(), resized.View()
		if first != second || !strings.Contains(first, "Whichever has the cable") || strings.Contains(first, "Wi-Fi") {
			t.Fatalf("%dx%d is unstable or incomplete:\n%s", size.Width, size.Height, first)
		}
	}
	press("a", "a")
	if view := wizard.View(); !strings.Contains(view, "enp2s0, no cable") {
		t.Fatalf("second port:\n%s", view)
	}
	// Esc leaves everything as it was, Enter keeps it.
	press("esc")
	if wizard.stage != applianceWizardOptions || wizard.port != "" {
		t.Fatalf("Esc saved the port %q", wizard.port)
	}
	wizard, _ = wizard.openNetwork()
	press("a", "a", "enter")
	answer, err := wizard.currentAnswer(true, checkTransactionID)
	if err != nil || wizard.stage != applianceWizardOptions || answer.Network.AdapterMAC != "02:00:00:00:00:02" {
		t.Fatalf("port not in the answer: %+v %v", answer.Network, err)
	}
	if view := wizard.View(); !strings.Contains(view, "Network cable, port enp2s0 (not plugged") {
		t.Fatalf("options:\n%s", view)
	}
	// Past the last port it is whichever has the cable again.
	wizard, _ = wizard.openNetwork()
	press("a", "enter")
	if wizard.port != "" {
		t.Fatalf("port = %q", wizard.port)
	}
}

func TestFixedAddressTakesThePortWithTheCable(t *testing.T) {
	c := applianceChoices{Network: "static", Address: "192.0.2.10/24", Gateway: "192.0.2.1", DNS: "192.0.2.53"}
	linked := []applianceNetworkAdapter{{Name: "enp2s0", MAC: "02:00:00:00:00:02", Carrier: true}, {Name: "enp1s0", MAC: "02:00:00:00:00:01"}}
	if got, err := c.fixedAddress(linked); err != nil || got.AdapterMAC != linked[0].MAC {
		t.Fatalf("%+v %v", got, err)
	}
	dark := []applianceNetworkAdapter{{Name: "enp1s0", MAC: "02:00:00:00:00:01"}, {Name: "enp2s0", MAC: "02:00:00:00:00:02"}}
	if _, err := c.fixedAddress(dark); err == nil || !strings.Contains(err.Error(), "Choose the port") {
		t.Fatalf("no cable: %v", err)
	}
	if got, err := c.fixedAddress(dark[:1]); err != nil || got.AdapterMAC != dark[0].MAC {
		t.Fatalf("only port: %+v %v", got, err)
	}
	for field, bad := range map[string]applianceChoices{
		"fixed address": {Address: "192.0.2.10", Gateway: c.Gateway, DNS: c.DNS},
		"gateway":       {Address: c.Address, Gateway: "x", DNS: c.DNS},
		"DNS":           {Address: c.Address, Gateway: c.Gateway},
	} {
		if _, err := bad.fixedAddress(linked); err == nil || !strings.Contains(err.Error(), field) {
			t.Fatalf("%s: %v", field, err)
		}
	}
}

func TestNetworkSummary(t *testing.T) {
	on := []applianceNetworkAdapter{{Name: "eno1", MAC: "02:00:00:00:00:01", Carrier: true}, {Name: "eno2", MAC: "02:00:00:00:00:02"}}
	off := []applianceNetworkAdapter{{Name: "eno1", MAC: "02:00:00:00:00:01"}}
	for want, got := range map[string]string{
		"Network cable":                                 networkSummary(applianceChoices{Network: "dhcp"}, on, true),
		"Set up later on the box's screen":              networkSummary(applianceChoices{Network: "dhcp"}, off, true),
		"Network cable (not plugged in yet)":            networkSummary(applianceChoices{Network: "dhcp"}, off, false),
		"Network cable, port eno1":                      networkSummary(applianceChoices{Network: "dhcp", AdapterMAC: on[0].MAC}, on, true),
		"Network cable, port eno2 (not plugged in yet)": networkSummary(applianceChoices{Network: "dhcp", AdapterMAC: on[1].MAC}, on, true),
		"Wi-Fi (Home)":                                  networkSummary(applianceChoices{Network: "wifi", WiFiSSID: "Home"}, off, true),
		"Fixed address 192.0.2.10/24":                   networkSummary(applianceChoices{Network: "static", Address: "192.0.2.10/24"}, on, true),
	} {
		if got != want {
			t.Errorf("summary = %q, want %q", got, want)
		}
	}
}

type wizardInventoryRunner struct {
	inventory string
}

func (r *wizardInventoryRunner) Run(name string, args ...string) (string, error) {
	if name == "lsblk" {
		return r.inventory, nil
	}
	return "", nil
}

func TestApplianceWizardReleasePolicyOffersChannelsAndCustomRepository(t *testing.T) {
	wizard := newApplianceWizardModel(installConfig{}, &applianceExecutionRunner{})
	if policy := wizard.releasePolicyAnswer(); policy != defaultApplianceReleasePolicy() {
		t.Fatalf("default wizard policy = %+v", policy)
	}
	press := func(keys ...tea.KeyType) {
		for _, key := range keys {
			wizard, _ = wizard.handleReleaseKey(tea.KeyMsg{Type: key})
		}
	}
	channels := func() []string {
		var listed []string
		for range len(wizardChannels) {
			policy := wizard.releasePolicyAnswer()
			if err := validateApplianceReleasePolicy(policy); err != nil {
				t.Fatalf("%+v: %v", policy, err)
			}
			listed = append(listed, policy.Channel)
			press(tea.KeyDown)
		}
		return listed
	}
	// The official source publishes Stable and Beta only; Down wraps between them.
	if got := strings.Join(channels(), ","); got != "stable,beta,stable,beta" {
		t.Fatalf("official channels = %s", got)
	}
	view := wizard.releaseView()
	if strings.Contains(view, "Early builds") || strings.Contains(view, "Every build") || !strings.Contains(view, "choose Repository URL") {
		t.Fatalf("official source view:\n%s", view)
	}
	press(tea.KeyRight)
	if wizard.releaseProvider != "custom" {
		t.Fatalf("provider = %s", wizard.releaseProvider)
	}
	input := wizard.releaseInputs["api"]
	input.SetValue("https://Forge.example.test/owner/YouEye.git")
	wizard.releaseInputs["api"] = input
	if got := strings.Join(channels(), ","); got != "stable,beta,alpha,dev" {
		t.Fatalf("repository URL channels = %s", got)
	}
	if view := wizard.releaseView(); !strings.Contains(view, "Early builds") || !strings.Contains(view, "Every build") || strings.Contains(view, "choose Repository URL") {
		t.Fatalf("repository URL view:\n%s", view)
	}
	press(tea.KeyUp)
	if policy := wizard.releasePolicyAnswer(); policy.Repository != "https://forge.example.test/owner/YouEye" || policy.Channel != "dev" {
		t.Fatalf("custom repository policy = %+v", policy)
	}
	// Back to the official source: Dev moves to Stable, Beta stays.
	press(tea.KeyLeft)
	if policy := wizard.releasePolicyAnswer(); policy.Repository != releasecache.OfficialRepository || policy.Channel != "stable" {
		t.Fatalf("official after dev = %+v", policy)
	}
	press(tea.KeyRight, tea.KeyDown, tea.KeyLeft)
	if policy := wizard.releasePolicyAnswer(); policy.Channel != "beta" {
		t.Fatalf("official after beta = %+v", policy)
	}
	press(tea.KeyRight)
	input.SetValue("https://forge.example.test/api/v1/repos/owner/YouEye/releases")
	wizard.releaseInputs["api"] = input
	if err := validateApplianceReleasePolicy(wizard.releasePolicyAnswer()); err == nil {
		t.Fatal("releases API URL accepted as a repository")
	}
}

// Each page of Advanced options: Save keeps the change, Back drops it, and
// both return to the list.
func TestAdvancedOptionsKeepOrDropAChange(t *testing.T) {
	enter, esc, down, tab := tea.KeyMsg{Type: tea.KeyEnter}, tea.KeyMsg{Type: tea.KeyEsc}, tea.KeyMsg{Type: tea.KeyDown}, tea.KeyMsg{Type: tea.KeyTab}
	typed := func(text string) tea.KeyMsg { return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(text)} }
	key := testPublicSSHKey(t)
	for row, tc := range []struct {
		title  string
		change []tea.KeyMsg
		row    string
	}{
		{"Software", []tea.KeyMsg{{Type: tea.KeyRight}, down, down, tab, typed("https://jk.example.test/owner/YouEye")}, "Alpha · Repository URL"},
		{"SSH keys", []tea.KeyMsg{down, typed(key)}, "Public key ssh-ed25519"},
		{"Root password", []tea.KeyMsg{enter, down, down, typed("a long one"), down, typed("a long one"), down}, "Set"},
		{"Network", []tea.KeyMsg{down, typed("192.0.2.10/24"), tab, typed("192.0.2.1"), tab, typed("192.0.2.53")}, "Fixed address 192.0.2.10/24"},
	} {
		t.Run(tc.title, func(t *testing.T) {
			h := newServeHarness(t)
			wizard := newApplianceWizardModel(h.server.config, &applianceExecutionRunner{})
			wizard, _ = wizard.Update(wizard.Init()())
			press := func(keys ...tea.KeyMsg) {
				for _, key := range keys {
					wizard, _ = wizard.Update(key)
				}
			}
			answer := func() applianceAnswer {
				answer, err := wizard.currentAnswer(true, checkTransactionID)
				if err != nil {
					t.Fatal(err)
				}
				return answer
			}
			press(enter, typed("a"))
			defaults, listed := answer(), wizard.View()
			if !strings.Contains(listed, "Advanced options") {
				t.Fatalf("A on the review:\n%s", listed)
			}
			for range row {
				press(down)
			}
			press(enter)
			if !strings.Contains(wizard.View(), tc.title) || wizard.stage == applianceWizardOptions {
				t.Fatalf("the page:\n%s", wizard.View())
			}
			press(tc.change...)
			press(esc)
			if wizard.stage != applianceWizardOptions || !reflect.DeepEqual(answer(), defaults) || strings.Contains(wizard.View(), tc.row) {
				t.Fatalf("Back kept the change:\n%s", wizard.View())
			}
			press(enter)
			press(tc.change...)
			press(enter)
			if wizard.stage != applianceWizardOptions || reflect.DeepEqual(answer(), defaults) || !strings.Contains(wizard.View(), tc.row) {
				t.Fatalf("Save lost the change (%s):\n%s", wizard.inputErr, wizard.View())
			}
			press(esc)
			if view := wizard.View(); wizard.stage != applianceWizardReview || !strings.Contains(view, tc.row) {
				t.Fatalf("review:\n%s", view)
			}
		})
	}
}

// An answer for the official source with a channel it does not publish is
// refused with the plain sentence; the same channel from a repository URL is
// accepted.
func TestApplianceAnswerRefusesUnpublishedOfficialChannels(t *testing.T) {
	for _, channel := range []string{"alpha", "dev"} {
		policy := applianceReleasePolicy{Schema: releasePolicySchema, Repository: releasecache.OfficialRepository, Channel: channel}
		err := validateApplianceReleasePolicy(policy)
		if !errors.Is(err, releasecache.ErrChannelNotPublished) || strings.Contains(err.Error(), "http") {
			t.Fatalf("official %s: %v", channel, err)
		}
		policy.Repository = "https://forge.example.test/owner/YouEye"
		if err := validateApplianceReleasePolicy(policy); err != nil {
			t.Fatalf("repository URL %s: %v", channel, err)
		}
	}
	for _, channel := range []string{"stable", "beta"} {
		if err := validateApplianceReleasePolicy(applianceReleasePolicy{Schema: releasePolicySchema, Repository: releasecache.OfficialRepository, Channel: channel}); err != nil {
			t.Fatalf("official %s: %v", channel, err)
		}
	}
}

// A drive with YouEye on it is erased like any other: no step offers to keep
// it, and the review and the confirmation say plainly that it goes.
func TestApplianceWizardErasesADriveWithYouEye(t *testing.T) {
	bundle := writeTestApplianceBundle(t)
	cfg := installConfig{}
	bundle.apply(&cfg)
	wizard := newApplianceWizardModel(cfg, &applianceExecutionRunner{})
	wizard.answerPath = filepath.Join(t.TempDir(), "answer.json")
	loaded, ok := wizard.Init()().(applianceWizardLoadedMsg)
	if !ok || loaded.err != nil {
		t.Fatalf("load = %v %v", ok, loaded.err)
	}
	loaded.installed = map[string]installedApplianceIdentity{loaded.disks[0].Path: {ImageVersion: "0.6.1", ReleaseVersion: "0.6.13"}}
	wizard, _ = wizard.Update(loaded)
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if wizard.stage != applianceWizardReview {
		t.Fatalf("stage = %v, want review: %s", wizard.stage, wizard.inputErr)
	}
	if view := wizard.View(); !strings.Contains(view, "Step 2 of 2") || !strings.Contains(view, "This drive has YouEye on it.") || strings.Contains(view, "reserve") {
		t.Fatalf("review = %s", view)
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	view := wizard.View()
	for _, want := range []string{"Erase this drive?", "This drive has YouEye on it. Installing erases it, with", "Yes, erase and install", "No, go back"} {
		if !strings.Contains(view, want) {
			t.Fatalf("confirmation lacks %q: %s", want, view)
		}
	}
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyDown})
	wizard, _ = wizard.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if !wizard.done {
		t.Fatalf("wizard did not finish: %s", wizard.inputErr)
	}
	raw, err := os.ReadFile(wizard.answerPath)
	if err != nil {
		t.Fatal(err)
	}
	answer, err := parseApplianceAnswer(raw)
	if err != nil {
		t.Fatal(err)
	}
	if answer.Operation != "erase-install" || !answer.EraseConfirmed {
		t.Fatalf("answer = %s %v, want a confirmed erase", answer.Operation, answer.EraseConfirmed)
	}
}
