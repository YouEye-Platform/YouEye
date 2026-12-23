package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

const testReleaseRepository = "https://forge.example/owner/YouEye"

func releaseTestServer(t *testing.T) *Server {
	t.Helper()
	s := NewServer("test", config.Default())
	s.coreBootstrapPath = t.TempDir()
	s.coreStatePath = t.TempDir()
	policy := systemupdate.ReleasePolicy{Schema: systemupdate.ReleasePolicySchema, Repository: testReleaseRepository, Channel: "stable", CoreManifestSHA256: strings.Repeat("a", 64)}
	if err := systemupdate.SaveReleasePolicy(filepath.Join(s.coreBootstrapPath, "release-policy.json"), policy); err != nil {
		t.Fatal(err)
	}
	return s
}

func stubChannelIndex(t *testing.T, fetch func(repository, channel string) (releasecache.ChannelIndex, []byte, error)) {
	t.Helper()
	old := fetchChannelIndex
	fetchChannelIndex = func(_ *http.Request, repository, channel string) (releasecache.ChannelIndex, []byte, error) {
		return fetch(repository, channel)
	}
	t.Cleanup(func() { fetchChannelIndex = old })
}

func decodeBody(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(w.Code, w.Body.String(), err)
	}
	return out
}

// The repository changes only through the same guarded path as the CLI
// (systemupdate.SetReleaseSource): its index is read once first, and every
// refusal leaves the policy as it was.
func TestReleaseChannelSwitchesRepository(t *testing.T) {
	const other = "https://github.com/YouEye-Platform/YouEye"
	put := func(s *Server, body string) (*httptest.ResponseRecorder, map[string]any) {
		w := httptest.NewRecorder()
		s.handleReleaseChannel(w, httptest.NewRequest(http.MethodPut, "/api/releases/channel", strings.NewReader(body)))
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w, out
	}
	oldBases := systemupdate.DownloadBasesPath
	systemupdate.DownloadBasesPath = filepath.Join(t.TempDir(), "download-bases.json")
	t.Cleanup(func() { systemupdate.DownloadBasesPath = oldBases })
	deployed := func(t *testing.T) *Server {
		s := releaseTestServer(t)
		s.firstDeployCompletePath = filepath.Join(t.TempDir(), "complete")
		if err := os.WriteFile(s.firstDeployCompletePath, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		return s
	}
	index := func(repository, channel string) releasecache.ChannelIndex {
		return releasecache.ChannelIndex{Channel: channel, Products: map[string]releasecache.ChannelEntry{"youeye": {Repository: repository, Version: "0.6.16"}}}
	}

	t.Run("ok and back", func(t *testing.T) {
		s := deployed(t)
		reads := []string{}
		stubChannelIndex(t, func(repository, channel string) (releasecache.ChannelIndex, []byte, error) {
			reads = append(reads, repository+" "+channel)
			return index(repository, channel), nil, nil
		})
		w, body := put(s, `{"channel":"beta","repository":"https://GitHub.com/YouEye-Platform/YouEye.git"}`)
		if w.Code != 200 || body["repository"] != other || body["channel"] != "beta" || body["head_version"] != "0.6.16" {
			t.Fatal(w.Code, body)
		}
		policy, err := systemupdate.LoadReleasePolicy(s.releasePolicyPath())
		if err != nil || policy.Repository != other || policy.Channel != "beta" || policy.CoreManifestSHA256 != strings.Repeat("a", 64) || policy.Schema != systemupdate.ReleasePolicySchema {
			t.Fatal(policy, err)
		}
		if fmt.Sprint(reads) != "["+other+" beta]" {
			t.Fatal(reads)
		}
		w, body = put(s, `{"channel":"stable","repository":"`+testReleaseRepository+`"}`)
		if w.Code != 200 || body["repository"] != testReleaseRepository || body["channel"] != "stable" {
			t.Fatal(w.Code, body)
		}
		// Only the channel: no index read, no head_version.
		reads = nil
		w, body = put(s, `{"channel":"dev"}`)
		if _, ok := body["head_version"]; w.Code != 200 || ok || len(reads) != 0 {
			t.Fatal(w.Code, body, reads)
		}
	})

	t.Run("official source: stable and beta only, a box already on dev keeps it", func(t *testing.T) {
		s := deployed(t)
		stubChannelIndex(t, func(repository, channel string) (releasecache.ChannelIndex, []byte, error) {
			return index(repository, channel), nil, nil
		})
		if w, body := put(s, `{"channel":"beta","repository":"`+other+`"}`); w.Code != 200 || body["channel"] != "beta" {
			t.Fatal(w.Code, body)
		}
		for _, channel := range []string{"dev", "alpha"} {
			if w, body := put(s, `{"channel":"`+channel+`"}`); w.Code != http.StatusBadRequest || body["error"] != releasecache.ErrChannelNotPublished.Error() {
				t.Fatal(channel, w.Code, body)
			}
		}
		// Set to dev before this check: it shows and keeps that setting.
		policy, _ := systemupdate.LoadReleasePolicy(s.releasePolicyPath())
		policy.Channel = "dev"
		if err := systemupdate.SaveReleasePolicy(s.releasePolicyPath(), policy); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		s.handleReleaseChannel(w, httptest.NewRequest(http.MethodGet, "/api/releases/channel", nil))
		if body := decodeBody(t, w); body["channel"] != "dev" || body["repository"] != other {
			t.Fatal(body)
		}
		if w, body := put(s, `{"channel":"dev"}`); w.Code != 200 || body["channel"] != "dev" {
			t.Fatal(w.Code, body)
		}
	})

	refusals := []struct {
		name, body string
		status     int
		deployed   bool
		fetch      func(repository, channel string) (releasecache.ChannelIndex, []byte, error)
		message    string
	}{
		{name: "official dev", body: `{"channel":"dev","repository":"` + other + `"}`, status: http.StatusBadRequest, deployed: true, message: releasecache.ErrChannelNotPublished.Error()},
		{name: "official alpha", body: `{"channel":"alpha","repository":"https://GitHub.com/YouEye-Platform/YouEye.git"}`, status: http.StatusBadRequest, deployed: true, message: releasecache.ErrChannelNotPublished.Error()},
		{name: "invalid URL", body: `{"channel":"beta","repository":"http://github.com/YouEye-Platform/YouEye"}`, status: http.StatusBadRequest, deployed: true},
		{name: "before first deploy", body: `{"channel":"beta","repository":"` + other + `"}`, status: http.StatusConflict},
		{name: "unreachable", body: `{"channel":"beta","repository":"` + other + `"}`, status: http.StatusBadGateway, deployed: true,
			fetch: func(string, string) (releasecache.ChannelIndex, []byte, error) {
				return releasecache.ChannelIndex{}, nil, fmt.Errorf("dial tcp: i/o timeout")
			}},
		{name: "not an index", body: `{"channel":"beta","repository":"` + other + `"}`, status: http.StatusUnprocessableEntity, deployed: true,
			fetch: func(string, string) (releasecache.ChannelIndex, []byte, error) {
				return releasecache.ChannelIndex{}, nil, fmt.Errorf("%w at x: decode", releasecache.ErrInvalidIndex)
			}},
		{name: "wrong repository", body: `{"channel":"beta","repository":"` + other + `"}`, status: http.StatusUnprocessableEntity, deployed: true,
			fetch: func(_, channel string) (releasecache.ChannelIndex, []byte, error) {
				return index(testReleaseRepository, channel), nil, nil
			}},
		{name: "no youeye", body: `{"channel":"beta","repository":"` + other + `"}`, status: http.StatusUnprocessableEntity, deployed: true,
			fetch: func(_, channel string) (releasecache.ChannelIndex, []byte, error) {
				return releasecache.ChannelIndex{Channel: channel, Products: map[string]releasecache.ChannelEntry{}}, nil, nil
			}},
	}
	for _, c := range refusals {
		t.Run(c.name, func(t *testing.T) {
			s := releaseTestServer(t)
			s.firstDeployCompletePath = filepath.Join(t.TempDir(), "complete")
			if c.deployed {
				s = deployed(t)
			}
			reads := 0
			stubChannelIndex(t, func(repository, channel string) (releasecache.ChannelIndex, []byte, error) {
				reads++
				if c.fetch == nil {
					return index(repository, channel), nil, nil
				}
				return c.fetch(repository, channel)
			})
			before, _ := os.ReadFile(s.releasePolicyPath())
			w, body := put(s, c.body)
			if w.Code != c.status || body["error"] == "" || c.message != "" && body["error"] != c.message {
				t.Fatal(w.Code, body)
			}
			if c.message != "" && reads != 0 {
				t.Fatal("an unpublished channel was looked up")
			}
			if after, _ := os.ReadFile(s.releasePolicyPath()); string(after) != string(before) {
				t.Fatal("a refused switch changed the policy")
			}
			if !c.deployed && reads != 0 {
				t.Fatal("index read before first deploy")
			}
		})
	}
}

func TestReleaseChannelGetAndPut(t *testing.T) {
	s := releaseTestServer(t)
	w := httptest.NewRecorder()
	s.handleReleaseChannel(w, httptest.NewRequest(http.MethodGet, "/api/releases/channel", nil))
	body := decodeBody(t, w)
	if w.Code != 200 || body["repository"] != testReleaseRepository || body["channel"] != "stable" {
		t.Fatal(w.Code, body)
	}
	if _, ok := body["installed_version"]; ok {
		t.Fatal("installed_version reported without a receipt", body)
	}

	for _, bad := range []string{`{"channel":"main"}`, `{"channel":""}`, `{"channel":"beta","source":"x"}`, `not json`} {
		w = httptest.NewRecorder()
		s.handleReleaseChannel(w, httptest.NewRequest(http.MethodPut, "/api/releases/channel", strings.NewReader(bad)))
		if w.Code != http.StatusBadRequest {
			t.Fatal(bad, w.Code, w.Body.String())
		}
	}
	w = httptest.NewRecorder()
	s.handleReleaseChannel(w, httptest.NewRequest(http.MethodPut, "/api/releases/channel", strings.NewReader(`{"channel":"beta"}`)))
	body = decodeBody(t, w)
	if w.Code != 200 || body["channel"] != "beta" || body["repository"] != testReleaseRepository {
		t.Fatal(w.Code, body)
	}
	policy, err := systemupdate.LoadReleasePolicy(filepath.Join(s.coreBootstrapPath, "release-policy.json"))
	if err != nil || policy.Channel != "beta" || policy.Repository != testReleaseRepository || policy.CoreManifestSHA256 != strings.Repeat("a", 64) {
		t.Fatal(policy, err)
	}
	w = httptest.NewRecorder()
	s.handleReleaseChannel(w, httptest.NewRequest(http.MethodPost, "/api/releases/channel", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatal(w.Code)
	}

	// The installed version comes from the core receipt.
	raw, err := os.ReadFile("../../../releasecache/testdata/core-release.json")
	if err != nil {
		t.Fatal(err)
	}
	release, digest, err := releasecache.ParseCoreRelease(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(s.coreStatePath, "targets"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.coreStatePath, "targets", digest+".json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	receipt, _ := json.Marshal(systemupdate.CoreReceipt{ManifestSHA256: digest, Release: release, AcceptedAt: "fixture", Evidence: "fixture", Machine: systemupdate.CoreMachineIdentity{InstallIDRef: "i", DeviceIDRef: "d", ParentDiskID: "p", StatePartUUID: "s", DataPartUUID: "x"}})
	if err := os.WriteFile(filepath.Join(s.coreStatePath, "committed.json"), receipt, 0600); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	s.handleReleaseChannel(w, httptest.NewRequest(http.MethodGet, "/api/releases/channel", nil))
	if body = decodeBody(t, w); body["installed_version"] != release.Version {
		t.Fatal(w.Code, body)
	}
	if _, ok := body["installed_build"]; ok {
		t.Fatal("a box names its release, never its build", body)
	}
}

func TestReleaseIndexCachesAndClassifiesErrors(t *testing.T) {
	s := releaseTestServer(t)
	index := releasecache.ChannelIndex{Schema: releasecache.ChannelIndexSchema, Channel: "stable", PublishedAt: "2026-11-12T10:00:00Z", Products: map[string]releasecache.ChannelEntry{
		"notes": {Repository: "https://forge.example/owner/YE-App-Notes", Tag: "v0.6.1-dev.1", Version: "0.6.1-dev.1", Build: "0.6.1-dev.1", Document: "product-release.json", SHA256: strings.Repeat("b", 64)},
	}}
	raw, _ := json.Marshal(index)
	sum := sha256.Sum256(raw)
	calls := 0
	var fail error
	stubChannelIndex(t, func(repository, channel string) (releasecache.ChannelIndex, []byte, error) {
		calls++
		if repository != testReleaseRepository {
			t.Fatal("index fetched for another repository", repository)
		}
		if fail != nil {
			return releasecache.ChannelIndex{}, nil, fail
		}
		i := index
		i.Channel = channel
		return i, raw, nil
	})
	get := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		s.handleReleaseIndex(w, httptest.NewRequest(http.MethodGet, "/api/releases/index", nil))
		return w
	}
	w := get()
	body := decodeBody(t, w)
	if w.Code != 200 || body["repository"] != testReleaseRepository || body["channel"] != "stable" || body["index_sha256"] != hex.EncodeToString(sum[:]) || calls != 1 {
		t.Fatal(w.Code, body, calls)
	}
	products := body["index"].(map[string]any)["products"].(map[string]any)
	if _, ok := products["notes"]; !ok {
		t.Fatal(body)
	}
	if w = get(); w.Code != 200 || calls != 1 {
		t.Fatal("index not cached", w.Code, calls)
	}
	// A channel change invalidates the cache.
	w = httptest.NewRecorder()
	s.handleReleaseChannel(w, httptest.NewRequest(http.MethodPut, "/api/releases/channel", strings.NewReader(`{"channel":"dev"}`)))
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	fail = fmt.Errorf("fetch: %w (HTTP 429 from forge.example)", releasecache.ErrRateLimited)
	w = get()
	body = decodeBody(t, w)
	if w.Code != http.StatusBadGateway || body["code"] != "rate_limited" || calls != 2 {
		t.Fatal(w.Code, body, calls)
	}
	// The host is not asked again during the backoff.
	if w = get(); w.Code != http.StatusBadGateway || decodeBody(t, w)["code"] != "rate_limited" || calls != 2 {
		t.Fatal("backoff not honoured", w.Code, calls)
	}
	s.releaseIndex.retry = time.Time{}
	fail = fmt.Errorf("%w (HTTP 404)", releasecache.ErrNotFound)
	if w = get(); w.Code != http.StatusBadGateway || decodeBody(t, w)["code"] != "unavailable" {
		t.Fatal(w.Code, w.Body.String())
	}
	s.releaseIndex.retry = time.Time{}
	fail = nil
	w = get()
	if body = decodeBody(t, w); w.Code != 200 || body["channel"] != "dev" {
		t.Fatal(w.Code, body)
	}
	w = httptest.NewRecorder()
	s.handleReleaseIndex(w, httptest.NewRequest(http.MethodPost, "/api/releases/index", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatal(w.Code)
	}
	// Without a protected policy there is nothing to follow.
	if err := os.Remove(filepath.Join(s.coreBootstrapPath, "release-policy.json")); err != nil {
		t.Fatal(err)
	}
	s.releaseIndex.key = ""
	if w = get(); w.Code != http.StatusBadGateway || decodeBody(t, w)["code"] != "invalid" {
		t.Fatal(w.Code, w.Body.String())
	}
}

type coreCheckFixture struct {
	candidate CoreUpdateCandidate
	err       error
}

func (f coreCheckFixture) Check(context.Context) (CoreUpdateCandidate, error) {
	return f.candidate, f.err
}
func (f coreCheckFixture) Submit(context.Context, string, CoreUpdateRequest) (CoreUpdateActionResult, error) {
	return CoreUpdateActionResult{}, fmt.Errorf("unused")
}

func TestCoreUpdateCheckReportsBehindAndRateLimit(t *testing.T) {
	s := NewServer("test", config.Default())
	s.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true, Capabilities: appliance.Capabilities{ImageUpdate: true}}, &appliance.Manifest{}, nil
	}
	s.SetCoreUpdateOperations(coreCheckFixture{candidate: CoreUpdateCandidate{Behind: true, Message: "channel beta is behind the installed version 0.6.1-dev.2; waiting for it to catch up"}})
	w := httptest.NewRecorder()
	s.handleCoreUpdateCheck(w, httptest.NewRequest(http.MethodGet, "/", nil))
	body := decodeBody(t, w)
	if w.Code != 200 || body["behind"] != true || !strings.Contains(body["message"].(string), "behind") {
		t.Fatal(w.Code, body)
	}
	s.SetCoreUpdateOperations(coreCheckFixture{err: fmt.Errorf("%w (HTTP 403 from github.com)", releasecache.ErrRateLimited)})
	w = httptest.NewRecorder()
	s.handleCoreUpdateCheck(w, httptest.NewRequest(http.MethodGet, "/", nil))
	body = decodeBody(t, w)
	if w.Code != http.StatusBadGateway || body["code"] != "rate_limited" || strings.Contains(body["error"].(string), "network") {
		t.Fatal(w.Code, body)
	}
}

// With no internet a read of the index waits on DNS lookups that are tried again; the Control Panel waits 60 s for
// an answer. The read is cut at releaseIndexFetchLimit and answered as unavailable (an offline-installed box then
// uses the release it brought), and the back-off answers the next request at once.
func TestReleaseIndexAnswersInTimeWithNoInternet(t *testing.T) {
	old := releaseIndexFetchLimit
	releaseIndexFetchLimit = 50 * time.Millisecond
	t.Cleanup(func() { releaseIndexFetchLimit = old })
	calls := 0
	oldFetch := fetchChannelIndex
	fetchChannelIndex = func(r *http.Request, _, _ string) (releasecache.ChannelIndex, []byte, error) {
		calls++
		<-r.Context().Done()
		return releasecache.ChannelIndex{}, nil, fmt.Errorf("lookup releases: %w", r.Context().Err())
	}
	t.Cleanup(func() { fetchChannelIndex = oldFetch })
	s := releaseTestServer(t)
	for range 2 {
		started := time.Now()
		w := httptest.NewRecorder()
		s.handleReleaseIndex(w, httptest.NewRequest(http.MethodGet, "/api/releases/index", nil))
		if w.Code != http.StatusBadGateway || decodeBody(t, w)["code"] != "unavailable" {
			t.Fatalf("answer %d %s, want 502 unavailable", w.Code, w.Body.String())
		}
		if took := time.Since(started); took > 5*time.Second {
			t.Fatalf("answered after %s", took)
		}
	}
	if calls != 1 {
		t.Fatalf("index read %d times, want once (the back-off answers the second)", calls)
	}
}
