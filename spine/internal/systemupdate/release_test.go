package systemupdate

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Release files are checked by digest, so any HTTPS host may serve them.
func TestSystemUpdateRedirectsAnyHTTPSHost(t *testing.T) {
	origin, _ := http.NewRequest("GET", "https://github.com/example/project/releases/download/v1/manifest.json", nil)
	cases := []struct {
		url     string
		allowed bool
	}{
		{"https://release-assets.githubusercontent.com/asset?sig=example&jwt=example", true},
		{"https://objects.githubusercontent.com/asset?sig=example", true},
		{"https://cdn.example.test/youeye/asset", true},
		{"https://mirror.example.test:8443/asset?sig=example", true},
		{"http://release-assets.githubusercontent.com/asset?sig=example", false},
		{"https://user:pass@release-assets.githubusercontent.com/asset?sig=example", false},
		{"https://release-assets.githubusercontent.com/asset?sig=example#fragment", false},
		{"https://api.github.com/repos/example/project/releases", false},
		{"https://forge.example.test/api/v1/repos/o/r/releases", false},
	}
	for _, tc := range cases {
		t.Run(tc.url, func(t *testing.T) {
			req, _ := http.NewRequest("GET", tc.url, nil)
			if err := validateSystemUpdateRedirect(req, []*http.Request{origin}); (err == nil) != tc.allowed {
				t.Fatalf("redirect allowed=%v: %v", tc.allowed, err)
			}
		})
	}
	// The original URL itself stays exact: no query, no credentials.
	for _, raw := range []string{"https://github.com/o/r/releases/download/t/a?x=1", "https://u:p@github.com/o/r/releases/download/t/a"} {
		req, _ := http.NewRequest("GET", raw, nil)
		if validateSystemUpdateRedirect(req, nil) == nil {
			t.Fatalf("inexact initial URL accepted: %s", raw)
		}
	}
	other, _ := http.NewRequest("GET", "http://forge.example.test/manifest.json", nil)
	req, _ := http.NewRequest("GET", "http://cdn.example.test/asset", nil)
	if validateSystemUpdateRedirect(req, []*http.Request{other}) != nil {
		t.Fatal("plain HTTP origin may redirect over HTTP (tests and local forges)")
	}
}

type signedRedirectTransport func(*http.Request) (*http.Response, error)

func (f signedRedirectTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestDownloadFollowsSignedGitHubRedirect(t *testing.T) {
	cfg := DefaultConfig()
	cfg.HTTPClient.Transport = signedRedirectTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "github.com" {
			return &http.Response{StatusCode: 302, Header: http.Header{"Location": []string{"https://release-assets.githubusercontent.com/asset?sig=test"}}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("signed metadata")), Request: r}, nil
	})
	m := &Manager{config: cfg}
	path := filepath.Join(t.TempDir(), "metadata")
	if err := m.downloadHTTP(context.Background(), "https://github.com/example/project/releases/download/v1/manifest.json", path, 1024); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "signed metadata" {
		t.Fatalf("download=%q err=%v", got, err)
	}
}

// A release document's size isn't known before it is read, so a left-over
// that is already whole shows only in the server's refusal of the rest.
func TestDownloadStartsOverWhenThereIsNothingLeftToSend(t *testing.T) {
	document := []byte("the release document")
	asked := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Header.Get("Range"))
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(document))
	}))
	defer server.Close()
	path := filepath.Join(t.TempDir(), "manifest.json")
	if err := os.WriteFile(path+".part", document, 0600); err != nil {
		t.Fatal(err)
	}
	m := New(Config{HTTPClient: server.Client()})
	if err := m.downloadSourceAtMost(context.Background(), server.URL+"/manifest.json", path+".part", path, 1024); err != nil {
		t.Fatal(err, asked)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, document) || len(asked) != 2 || asked[1] != "" {
		t.Fatalf("%q %v, asked %q", got, err, asked)
	}
}
