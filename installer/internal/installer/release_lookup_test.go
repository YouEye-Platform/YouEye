package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

// channelHosts serves the channels of one repository, each with a release
// whose image manifest is given.
func channelHosts(t *testing.T, repository string, images map[string][]byte) *releaseHosts {
	t.Helper()
	files := map[string]string{}
	number := 0
	for channel, image := range images {
		raw, _ := fixtureCoreRelease(t)
		number++
		raw = bytes.ReplaceAll(raw, []byte(testFixtureVersion), []byte(fmt.Sprintf("0.6.%d-dev.1", number)))
		var release releasecache.CoreRelease
		if err := json.Unmarshal(raw, &release); err != nil {
			t.Fatal(err)
		}
		base := strings.TrimPrefix(repository, "https://") + "/releases/download/"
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
		files[base+"channel-"+channel+"/index.json"] = testChannelIndex(channel, repository, release.Tag, release.Version, coreManifestDigest(document))
	}
	return newReleaseHosts(t, files, nil)
}

func lookupHosts(t *testing.T, image []byte) *releaseHosts {
	t.Helper()
	return channelHosts(t, lookupRepository, map[string][]byte{"dev": image})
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

func TestTheRefusalNamesDevOnlyWhereItHelps(t *testing.T) {
	for _, tc := range []struct {
		channel  string
		choosing bool
		hint     bool
	}{{"stable", true, true}, {"dev", true, false}, {"dev", false, true}} {
		text := (&coreMediaMismatchError{imageVersion: "0.9.0-dev.2", release: "0.8.0", channel: tc.channel, choosing: tc.choosing}).Error()
		if strings.Contains(text, "usually Dev") != tc.hint {
			t.Errorf("%s, choosing %v: %s", tc.channel, tc.choosing, text)
		}
	}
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
	w, _ = w.openReview()
	if !strings.Contains(w.View(), "This installer is too old.") {
		t.Fatalf("not said:\n%s", w.View())
	}
	if next, _ := w.Update(tea.KeyMsg{Type: tea.KeyEnter}); next.stage != applianceWizardReview {
		t.Fatalf("the review went on to %v", next.stage)
	}
	w.stage, w.eraseCur = applianceWizardErase, 1
	if next, _ := w.finish(); next.done || next.stage != applianceWizardReview {
		t.Fatalf("installed %v, stage %v", next.done, next.stage)
	}
	choices.Channel = "beta"
	if status, body := h.post("/api/install", serveInstallRequest{Choices: choices, EraseConfirmed: true}); status != 202 {
		t.Fatalf("another channel = %d %v", status, body)
	}
}

// An installer newer than its channel is told the channel that takes it.
func TestReleaseLookupOffersTheChannelThatTakesThisInstaller(t *testing.T) {
	older, same, newer := imageManifest(t, "0.8.0", 1), imageManifest(t, "0.9.0", 1), imageManifest(t, "0.10.0", 1)
	another := imageManifest(t, "0.10.0", 2)
	for name, tc := range map[string]struct {
		repository string
		channel    string
		images     map[string][]byte
		offer      string
	}{
		"a Beta ISO on Stable":                  {releasecache.OfficialRepository, "stable", map[string][]byte{"stable": older, "beta": same}, "beta"},
		"a Dev ISO on the official source":      {releasecache.OfficialRepository, "stable", map[string][]byte{"stable": older, "beta": older}, ""},
		"too old for Stable":                    {releasecache.OfficialRepository, "stable", map[string][]byte{"stable": another, "beta": same}, ""},
		"only one channel answers":              {releasecache.OfficialRepository, "stable", map[string][]byte{"stable": older}, ""},
		"a Dev ISO from a repository URL":       {lookupRepository, "stable", map[string][]byte{"stable": older, "beta": older, "alpha": another, "dev": newer}, "dev"},
		"the first that takes it, not the last": {lookupRepository, "beta", map[string][]byte{"stable": older, "beta": older, "alpha": same, "dev": newer}, "alpha"},
	} {
		t.Run(name, func(t *testing.T) {
			var media applianceBundleManifest
			media.ImageVersion, media.FirmwareMode, media.DiskLayout.Version = "0.9.0", "uefi", 1
			hosts := channelHosts(t, tc.repository, tc.images)
			lookup := newReleaseLookup(verifiedApplianceBundle{Manifest: media, ManifestSHA256: coreManifestDigest(same)}, nil)
			lookup.client = func() *http.Client { return hosts.Client }
			policy := applianceReleasePolicy{Schema: releasePolicySchema, Repository: tc.repository, Channel: tc.channel}
			verdict := lookup.look(context.Background(), policy)
			if verdict.refusal() == nil || verdict.Channel != tc.offer {
				t.Fatalf("verdict = %+v", verdict)
			}
			if tc.offer == "" {
				return
			}
			// The offered one is known already, so choosing it needs no wait.
			policy.Channel = tc.offer
			if verdict := lookup.verdict(policy); verdict.refusal() != nil {
				t.Fatalf("%s = %+v", tc.offer, verdict)
			}
		})
	}
}

// The refusal counts while the other channels still have not answered.
func TestARefusalDoesNotWaitForTheOffer(t *testing.T) {
	var media applianceBundleManifest
	media.ImageVersion, media.FirmwareMode, media.DiskLayout.Version = "0.9.0", "uefi", 1
	policy := defaultApplianceReleasePolicy()
	hosts := channelHosts(t, policy.Repository, map[string][]byte{"stable": imageManifest(t, "0.8.0", 1)})
	lookup := newReleaseLookup(verifiedApplianceBundle{Manifest: media}, nil)
	asked := make(chan struct{})
	lookup.client = func() *http.Client {
		return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if strings.Contains(r.URL.Path, "channel-beta") {
				close(asked)
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return hosts.Client.Transport.RoundTrip(r)
		})}
	}
	ctx, end := context.WithCancel(context.Background())
	done := make(chan releaseVerdict)
	go func() { done <- lookup.look(ctx, policy) }()
	<-asked
	if lookup.verdict(policy).refusal() == nil {
		t.Fatal("not refused yet")
	}
	end()
	if verdict := <-done; verdict.refusal() == nil || verdict.Channel != "" {
		t.Fatalf("verdict = %+v", verdict)
	}
}

func TestTheReviewOffersTheOtherChannel(t *testing.T) {
	h := newServeHarness(t)
	refused := releaseVerdict{State: "refused", Text: "This ISO is newer.", Channel: "beta"}
	w := h.server.inventory
	press := func(key string) {
		msg := tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(key)}
		if key == "enter" {
			msg = tea.KeyMsg{Type: tea.KeyEnter}
		}
		w, _ = w.Update(msg)
	}
	press("enter")
	if w.stage != applianceWizardReview || w.asking != w.releasePolicyAnswer() {
		t.Fatalf("stage %v asks %+v", w.stage, w.asking)
	}
	// Nothing has answered: the erase page opens. The late refusal leaves it.
	press("enter")
	if w.stage != applianceWizardErase {
		t.Fatalf("Install waits for the answer: stage %v", w.stage)
	}
	stable := w.releasePolicyAnswer()
	w.lookup.known[stable] = refused
	w, _ = w.Update(lookupMsg{policy: stable, verdict: refused})
	view := w.View()
	if w.stage != applianceWizardReview || !strings.Contains(view, "This ISO is newer.") || !strings.Contains(view, "Use Beta") || strings.Contains(view, "Enter install") {
		t.Fatalf("stage %v:\n%s", w.stage, view)
	}
	press("enter")
	if w.stage != applianceWizardReview {
		t.Fatalf("a refused channel goes on to %v", w.stage)
	}
	press("U")
	if view := w.View(); w.channel() != "beta" || strings.Contains(view, "newer") || !strings.Contains(view, "Enter install") {
		t.Fatalf("channel %s:\n%s", w.channel(), view)
	}
	// An answer for the channel before it is dropped.
	w, _ = w.Update(lookupMsg{policy: stable, verdict: refused})
	press("enter")
	if w.stage != applianceWizardErase {
		t.Fatalf("stage %v", w.stage)
	}
	// Without an offer there is only the reason, and U does nothing.
	beta := w.releasePolicyAnswer()
	w, _ = w.Update(lookupMsg{policy: beta, verdict: releaseVerdict{State: "refused", Text: "Too old."}})
	press("u")
	if view := w.View(); w.channel() != "beta" || !strings.Contains(view, "Too old.") || strings.Contains(view, "Use ") || !strings.Contains(view, "Advanced options") {
		t.Fatalf("no offer:\n%s", view)
	}
}
