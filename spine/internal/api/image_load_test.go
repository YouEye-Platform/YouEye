package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/ociimage"
)

func TestImageLoadAPI(t *testing.T) {
	root := t.TempDir()
	previousRoot := imageLoadRoot
	imageLoadRoot = filepath.Join(root, "data")
	t.Cleanup(func() { imageLoadRoot = previousRoot })
	if err := os.MkdirAll(filepath.Join(imageLoadRoot, "uploads"), 0o755); err != nil {
		t.Fatal(err)
	}
	inside := filepath.Join(imageLoadRoot, "uploads", "image.tar")
	outside := filepath.Join(root, "elsewhere.tar")
	for _, name := range []string{inside, outside} {
		if err := os.WriteFile(name, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	link := filepath.Join(imageLoadRoot, "uploads", "link.tar")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}

	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	good := "sha256:" + strings.Repeat("a", 64)
	var asked []string
	server.imageLoader = func(_ context.Context, file, expect string) (ociimage.Result, error) {
		asked = append(asked, file)
		switch expect {
		case good:
			return ociimage.Result{Digest: good, Fingerprint: strings.Repeat("f", 64)}, nil
		case "mismatch":
			return ociimage.Result{}, &ociimage.Error{Code: ociimage.CodeDigestMismatch, Message: "the file is another image"}
		case "broken":
			return ociimage.Result{}, &ociimage.Error{Code: ociimage.CodeInvalidArchive, Message: "not an archive"}
		case "full":
			return ociimage.Result{}, &ociimage.Error{Code: ociimage.CodeNoSpace, Message: "no space"}
		}
		return ociimage.Result{}, &ociimage.Error{Code: ociimage.CodeInvalidRequest, Message: "bad digest"}
	}
	post := func(body any) *httptest.ResponseRecorder {
		data, _ := json.Marshal(body)
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/appliance/images/load", strings.NewReader(string(data))))
		return response
	}

	response := post(map[string]string{"path": inside, "expect": good})
	var result ociimage.Result
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.Fingerprint != strings.Repeat("f", 64) {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	for expect, status := range map[string]int{"mismatch": http.StatusConflict, "broken": http.StatusUnprocessableEntity, "full": http.StatusInsufficientStorage, "x": http.StatusBadRequest} {
		response := post(map[string]string{"path": inside, "expect": expect})
		var refusal map[string]string
		if response.Code != status || json.Unmarshal(response.Body.Bytes(), &refusal) != nil || refusal["code"] == "" || refusal["error"] == "" {
			t.Errorf("%s: status=%d body=%s", expect, response.Code, response.Body.String())
		}
	}
	// Files outside the data folder, through a link too, relative paths and extra fields are refused unread.
	asked = nil
	for _, body := range []any{
		map[string]string{"path": outside, "expect": good},
		map[string]string{"path": link, "expect": good},
		map[string]string{"path": "uploads/image.tar", "expect": good},
		map[string]string{"path": filepath.Join(imageLoadRoot, "uploads", "..", "..", "elsewhere.tar"), "expect": good},
		map[string]string{"path": inside, "expect": good, "alias": "x"},
	} {
		if response := post(body); response.Code != http.StatusBadRequest {
			t.Errorf("%v: status=%d body=%s", body, response.Code, response.Body.String())
		}
	}
	if len(asked) != 0 {
		t.Fatalf("the loader was asked for %v", asked)
	}
	response = httptest.NewRecorder()
	server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/appliance/images/load", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status=%d", response.Code)
	}
}
