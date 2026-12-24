package installer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/youeye-platform/YouEye/releasecache"
)

const lookupRepository = "https://forge.example.test/owner/YouEye"

var lookupPolicy = applianceReleasePolicy{Schema: releasePolicySchema, Repository: lookupRepository, Channel: "dev"}

// lookupHosts serves a channel whose release's image manifest is image.
func lookupHosts(t *testing.T, image []byte) *releaseHosts {
	t.Helper()
	raw, _ := fixtureCoreRelease(t)
	var release releasecache.CoreRelease
	if err := json.Unmarshal(raw, &release); err != nil {
		t.Fatal(err)
	}
	base := "forge.example.test/owner/YouEye/releases/download/"
	files := map[string]string{}
	for index, member := range release.Members {
		if member.Role == "appliance" {
			release.Members[index].Artifact.SHA256 = coreManifestDigest(image)
			release.Members[index].Artifact.SizeBytes = int64(len(image))
			files[base+release.Tag+"/"+member.Artifact.Name] = string(image)
		}
	}
	document, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	files[base+release.Tag+"/core-release.json"] = string(document)
	files[base+"channel-dev/index.json"] = testChannelIndex("dev", lookupRepository, release.Tag, release.Version, coreManifestDigest(document))
	return newReleaseHosts(t, files, nil)
}

func imageManifest(t *testing.T, version string, layout int) []byte {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"image_version": version, "architecture": runtime.GOARCH, "firmware_mode": "uefi", "disk_layout": map[string]int{"version": layout},
		"state_schema_min": 1, "state_schema_max": applianceStateSchema, "data_schema_min": 1, "data_schema_max": applianceDataSchema,
		"a_later_field": true,
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestReleaseLookupSaysWhatTheChannelMeans(t *testing.T) {
	var media applianceBundleManifest
	media.ImageVersion, media.FirmwareMode, media.DiskLayout.Version = "0.9.0", "uefi", 1
	for name, tc := range map[string]struct {
		image []byte
		state string
		text  string
	}{
		"older installer":    {imageManifest(t, "0.10.0", 1), "downloads", "The first start downloads YouEye "},
		"newer installer":    {imageManifest(t, "0.8.0", 1), "refused", "Choose the channel this ISO came from"},
		"another layout":     {imageManifest(t, "0.10.0", 2), "refused", "This installer is too old"},
		"unreadable version": {imageManifest(t, "later", 1), "refused", "This installer is too old"},
	} {
		t.Run(name, func(t *testing.T) {
			hosts := lookupHosts(t, tc.image)
			lookup := newReleaseLookup(verifiedApplianceBundle{Manifest: media, ManifestSHA256: strings.Repeat("a", 64)}, nil)
			lookup.client = func() *http.Client { return hosts.Client }
			verdict := lookup.look(context.Background(), lookupPolicy)
			if verdict.State != tc.state || !strings.Contains(verdict.Text, tc.text) {
				t.Fatalf("verdict = %+v", verdict)
			}
			if lookup.verdict(lookupPolicy) != verdict || (verdict.refusal() != nil) != (tc.state == "refused") {
				t.Fatal("the answer was not kept")
			}
			if other := lookup.verdict(defaultApplianceReleasePolicy()); other.State != "" {
				t.Fatalf("another channel got %+v", other)
			}
		})
	}
	t.Run("same image", func(t *testing.T) {
		image := imageManifest(t, "0.9.0", 1)
		hosts := lookupHosts(t, image)
		lookup := newReleaseLookup(verifiedApplianceBundle{Manifest: media, ManifestSHA256: coreManifestDigest(image)}, nil)
		lookup.client = func() *http.Client { return hosts.Client }
		if verdict := lookup.look(context.Background(), lookupPolicy); verdict != (releaseVerdict{}) {
			t.Fatalf("verdict = %+v", verdict)
		}
	})
}

func TestReleaseLookupWithoutAnAnswerSaysNothing(t *testing.T) {
	lookup := newReleaseLookup(verifiedApplianceBundle{}, nil)
	lookup.limit = 50 * time.Millisecond
	for name, transport := range map[string]roundTripFunc{
		"no internet": func(*http.Request) (*http.Response, error) { return nil, errors.New("no route") },
		"no answer": func(r *http.Request) (*http.Response, error) {
			<-r.Context().Done()
			return nil, r.Context().Err()
		},
	} {
		lookup.client = func() *http.Client { return &http.Client{Transport: transport} }
		started := time.Now()
		if verdict := lookup.look(context.Background(), lookupPolicy); verdict != (releaseVerdict{}) || time.Since(started) > 5*time.Second {
			t.Fatalf("%s: %+v after %s", name, verdict, time.Since(started))
		}
	}
	// A refusal stays known when the network goes away afterwards.
	refused := releaseVerdict{State: "refused", Text: "No."}
	lookup.known[lookupPolicy] = refused
	if lookup.look(context.Background(), lookupPolicy) != refused {
		t.Fatal("a failed question forgot the refusal")
	}
	// An offline installer asks nothing.
	if offline := newReleaseLookup(verifiedApplianceBundle{}, &offlineRelease{}); offline.look(context.Background(), lookupPolicy) != (releaseVerdict{}) || offline.verdict(lookupPolicy).refusal() != nil {
		t.Fatal("offline lookup")
	}
}

func TestARefusedReleaseIsNeverInstalled(t *testing.T) {
	h := newServeHarness(t)
	h.server.inventory.lookup.known[defaultApplianceReleasePolicy()] = releaseVerdict{State: "refused", Text: "This installer is too old."}
	choices := applianceChoices{Disk: "/dev/vda", Network: "dhcp", Channel: "stable"}
	if status, body := h.post("/api/install", serveInstallRequest{Choices: choices, EraseConfirmed: true}); status != 422 || body["error"] != "This installer is too old." || len(h.started) > 0 {
		t.Fatalf("install = %d %v", status, body)
	}
	w := h.server.inventory
	w.stage = applianceWizardRelease
	w, _ = w.Update(lookupMsg{verdict: w.lookup.verdict(w.releasePolicyAnswer())})
	if !strings.Contains(w.View(), "This installer is too old.") {
		t.Fatalf("not said:\n%s", w.View())
	}
	for _, stage := range []applianceWizardStage{applianceWizardRelease, applianceWizardReview} {
		w.stage = stage
		if next, _ := w.Update(tea.KeyMsg{Type: tea.KeyEnter}); next.stage != stage || next.inputErr == "" {
			t.Fatalf("stage %v went on to %v", stage, next.stage)
		}
	}
	w.stage, w.eraseCur = applianceWizardErase, 1
	if next, _ := w.finish(); next.done {
		t.Fatal("installed")
	}
	choices.Channel = "beta"
	if status, body := h.post("/api/install", serveInstallRequest{Choices: choices, EraseConfirmed: true}); status != 202 {
		t.Fatalf("another channel = %d %v", status, body)
	}
}
