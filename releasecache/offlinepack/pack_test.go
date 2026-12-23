package offlinepack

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

	"github.com/youeye-platform/YouEye/releasecache"
)

const repo = "https://forge.example.org/youeye/YouEye"
const base = "https://files.example.org/youeye"

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// serve answers https://<host>/<path> from files (keyed host+path) and counts
// each request.
func serve(t *testing.T, files map[string]string) (*http.Client, map[string]int) {
	return serveAuth(t, files, "", "", "")
}

// serveAuth is serve with host asking for a bearer token (a 401 with challenge)
// until a request carries token.
func serveAuth(t *testing.T, files map[string]string, host, token, challenge string) (*http.Client, map[string]int) {
	t.Helper()
	asked := map[string]int{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Host + r.URL.EscapedPath()
		asked[key]++
		if r.Host == host && r.Header.Get("Authorization") != "Bearer "+token {
			w.Header().Set("WWW-Authenticate", challenge)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		body, ok := files[key]
		if !ok {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, body)
	}))
	t.Cleanup(server.Close)
	target := server.Listener.Addr().String()
	inner := server.Client().Transport.(*http.Transport)
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		clone := r.Clone(r.Context())
		clone.Host = r.URL.Host
		clone.URL.Host = target
		return inner.RoundTrip(clone)
	})}, asked
}

func digest(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func hostPath(u string) string { return strings.TrimPrefix(u, "https://") }

// release publishes a core release on channel beta below base (or the
// repository's own layout when downloadBase is empty) and returns its files.
func release(t *testing.T, downloadBase string, bodies map[string]string) (map[string]string, string) {
	t.Helper()
	raw, err := os.ReadFile("../testdata/core-release.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, m := range doc["members"].([]any) {
		member := m.(map[string]any)
		body, ok := bodies[member["role"].(string)]
		if !ok {
			continue
		}
		artifact := member["artifact"].(map[string]any)
		artifact["sha256"], artifact["size_bytes"] = digest(body), len(body)
		name := artifact["name"].(string)
		files[hostPath(releasecache.ReleaseFileURL(repo, downloadBase, "youeye-v0.6.1-dev.1", name))] = body
	}
	document, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	files[hostPath(releasecache.ReleaseFileURL(repo, downloadBase, "youeye-v0.6.1-dev.1", "core-release.json"))] = string(document)
	entry := fmt.Sprintf(`{"repository":%q,"tag":"youeye-v0.6.1-dev.1","version":"0.6.1-dev.1","document":"core-release.json","sha256":%q`, repo, digest(string(document)))
	if downloadBase != "" {
		entry += fmt.Sprintf(`,"download_base":%q`, downloadBase)
	}
	files[hostPath(repo+"/releases/download/channel-beta/index.json")] = `{"schema":"youeye.channel.v1","channel":"beta","published_at":"2026-12-18T10:00:00Z","products":{"youeye":` + entry + `}}}`
	return files, string(document)
}

var coreBodies = map[string]string{"spine": "spine binary", "cp": "control panel tar", "ui": "dashboard tar"}

func TestPackCoreFromADownloadBase(t *testing.T) {
	files, document := release(t, base, coreBodies)
	client, asked := serve(t, files)
	dir := filepath.Join(t.TempDir(), "offline")
	w, err := NewWriter(dir, client)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	core, err := ResolveCore(ctx, w, repo, "beta", "0.6.1-dev.1")
	if err != nil {
		t.Fatal(err)
	}
	if err := AddCore(ctx, w, repo, core); err != nil {
		t.Fatal(err)
	}
	media, err := w.Finish(releasecache.OfflineBundle{Repository: repo, Channel: "beta", YouEye: core.Entry}, core.Document)
	if err != nil {
		t.Fatal(err)
	}
	if string(media.CoreRelease) != document {
		t.Fatal("core-release.json is not the published bytes")
	}
	for _, name := range []string{"spine-linux-amd64", "cp-standalone.tar", "ui-standalone.tar", "core-release.json"} {
		for _, at := range []string{releasecache.ReleaseFileURL(repo, base, "youeye-v0.6.1-dev.1", name), releasecache.ReleaseFileURL(repo, "", "youeye-v0.6.1-dev.1", name)} {
			if _, ok := media.Index.Objects[at]; !ok {
				t.Errorf("%s is not kept", at)
			}
		}
	}
	// Each file is downloaded once and stored once.
	for key, n := range asked {
		if n > 1 {
			t.Errorf("%s was downloaded %d times", key, n)
		}
	}
	var want int64
	for _, body := range coreBodies {
		want += int64(len(body))
	}
	if media.Bundle.Bytes != want+int64(len(document)) {
		t.Errorf("bytes = %d, want %d", media.Bundle.Bytes, want+int64(len(document)))
	}
	// The box reads it like any cached file.
	f, n, err := releasecache.OpenMedia(filepath.Join(dir, "release-cache"), releasecache.ReleaseFileURL(repo, "", "youeye-v0.6.1-dev.1", "cp-standalone.tar"))
	if err != nil || n != int64(len(coreBodies["cp"])) {
		t.Fatalf("OpenMedia: %v (%d bytes)", err, n)
	}
	f.Close()
}

func TestPackRefusesWhatDiffersFromItsPin(t *testing.T) {
	files, _ := release(t, "", coreBodies)
	files[hostPath(releasecache.ReleaseFileURL(repo, "", "youeye-v0.6.1-dev.1", "ui-standalone.tar"))] = "dashboard tAr"
	client, _ := serve(t, files)
	dir := filepath.Join(t.TempDir(), "offline")
	w, _ := NewWriter(dir, client)
	ctx := context.Background()
	core, err := ResolveCore(ctx, w, repo, "beta", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := AddCore(ctx, w, repo, core); err == nil || !strings.Contains(err.Error(), "ui member") {
		t.Fatalf("AddCore = %v, want the dashboard refused", err)
	}
}

func TestPackRefusesAnotherVersion(t *testing.T) {
	files, _ := release(t, "", coreBodies)
	client, _ := serve(t, files)
	w, _ := NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	if _, err := ResolveCore(context.Background(), w, repo, "beta", "0.6.2"); err == nil || !strings.Contains(err.Error(), "not 0.6.2") {
		t.Fatalf("ResolveCore = %v", err)
	}
}

func TestWriterKeepsEachObjectOnceAndRefusesAConflictingURL(t *testing.T) {
	client, _ := serve(t, map[string]string{"a.example.org/x": "same", "a.example.org/y": "same", "a.example.org/z": "other"})
	dir := filepath.Join(t.TempDir(), "offline")
	w, _ := NewWriter(dir, client)
	ctx := context.Background()
	for _, u := range []string{"https://a.example.org/x", "https://a.example.org/y"} {
		if err := w.Download(ctx, u, digest("same"), 4, 4); err != nil {
			t.Fatal(err)
		}
	}
	if w.Bytes() != 4 {
		t.Fatalf("bytes = %d", w.Bytes())
	}
	if err := w.Download(ctx, "https://a.example.org/x", digest("other"), 5, 5); err == nil {
		t.Fatal("a URL pinned twice differently was accepted")
	}
	if _, err := w.Fetch(ctx, "https://a.example.org/z", 100); err != nil {
		t.Fatal(err)
	}
	if err := w.Alias("https://a.example.org/z", "https://a.example.org/x"); err == nil {
		t.Fatal("an alias over another object was accepted")
	}
	if _, err := NewWriter(dir, client); err == nil {
		t.Fatal("NewWriter reused a folder")
	}
}
