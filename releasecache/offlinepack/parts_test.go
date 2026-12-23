package offlinepack

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/releasecache"
)

func gz(t *testing.T, body string) string {
	var b bytes.Buffer
	z := gzip.NewWriter(&b)
	tw := tar.NewWriter(z)
	tw.WriteHeader(&tar.Header{Name: "hello", Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
	tw.Write([]byte(body))
	tw.Close()
	z.Close()
	return b.String()
}

// registryFiles serves one multi-platform image at registry.example.org/team/app.
func registryFiles(t *testing.T, layerType string) (map[string]string, string, string) {
	layer := gz(t, "hi")
	config := `{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:0"]}}`
	other := `{"architecture":"arm64","os":"linux"}`
	manifest := fmt.Sprintf(`{"schemaVersion":2,"mediaType":%q,"config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"sha256:%s","size":%d},"layers":[{"mediaType":%q,"digest":"sha256:%s","size":%d}]}`,
		ociManifest, digest(config), len(config), layerType, digest(layer), len(layer))
	index := fmt.Sprintf(`{"schemaVersion":2,"mediaType":%q,"manifests":[{"mediaType":%q,"digest":"sha256:%s","size":%d,"platform":{"os":"linux","architecture":"amd64"}},{"mediaType":%q,"digest":"sha256:%s","size":%d,"platform":{"os":"linux","architecture":"arm64"}},{"mediaType":%q,"digest":"sha256:%s","size":1,"platform":{"os":"unknown","architecture":"unknown"}}]}`,
		ociIndex, ociManifest, digest(manifest), len(manifest), ociManifest, digest(other), len(other), ociManifest, digest("x"))
	base := "registry.example.org/v2/team/app"
	return map[string]string{
		base + "/manifests/sha256:" + digest(index):    index,
		base + "/manifests/sha256:" + digest(manifest): manifest,
		base + "/blobs/sha256:" + digest(config):       config,
		base + "/blobs/sha256:" + digest(layer):        layer,
		"auth.example.org/token":                       `{"token":"pull-token"}`,
	}, "registry.example.org/team/app@sha256:" + digest(index), digest(manifest)
}

func TestPullImageWritesTheLayoutBoxesLoad(t *testing.T) {
	files, image, amd64 := registryFiles(t, "application/vnd.oci.image.layer.v1.tar+gzip")
	client, asked := serveAuth(t, files, "registry.example.org", "pull-token",
		`Bearer realm="https://auth.example.org/token",service="registry.example.org",scope="repository:team/app:pull"`)
	w, _ := NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	obj, err := PullImage(context.Background(), w, image)
	if err != nil {
		t.Fatal(err)
	}
	if asked["auth.example.org/token"] != 1 {
		t.Errorf("token asked %d times", asked["auth.example.org/token"])
	}
	key, _ := releasecache.OfflineImageKey(image)
	if w.objects[key] != obj {
		t.Fatal("the archive is not kept under its image key")
	}
	raw, _ := w.Read(key)
	entries := map[string][]byte{}
	tr := tar.NewReader(bytes.NewReader(raw))
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		entries[h.Name], _ = io.ReadAll(tr)
	}
	var index struct {
		Manifests []descriptor `json:"manifests"`
	}
	json.Unmarshal(entries["index.json"], &index)
	pinned := image[strings.Index(image, "@")+1:]
	if len(index.Manifests) != 1 || index.Manifests[0].Digest != pinned || index.Manifests[0].MediaType != ociIndex {
		t.Fatalf("index.json = %s, want the pinned index", entries["index.json"])
	}
	if string(entries["oci-layout"]) != `{"imageLayoutVersion":"1.0.0"}` {
		t.Error("oci-layout missing")
	}
	// The index, the amd64 manifest, its config and layer: no other platform.
	blobs := 0
	for name, body := range entries {
		if hexDigest, ok := strings.CutPrefix(name, "blobs/sha256/"); ok {
			blobs++
			if digest(string(body)) != hexDigest {
				t.Errorf("%s differs from its name", name)
			}
		}
	}
	if blobs != 4 || entries["blobs/sha256/"+amd64] == nil {
		t.Errorf("%d blobs, want the index, the amd64 manifest, config and layer", blobs)
	}
}

func TestPullImageRefusesWhatBoxesCantLoad(t *testing.T) {
	files, image, _ := registryFiles(t, "application/vnd.oci.image.layer.v1.tar+zstd")
	client, _ := serveAuth(t, files, "", "", "")
	w, _ := NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	if _, err := PullImage(context.Background(), w, image); err == nil || !strings.Contains(err.Error(), "can't load") {
		t.Fatalf("PullImage = %v, want a zstd layer refused", err)
	}
	files, image, _ = registryFiles(t, "application/vnd.oci.image.layer.v1.tar+gzip")
	for key, body := range files {
		if strings.Contains(key, "/blobs/") && strings.HasPrefix(body, "\x1f\x8b") {
			files[key] = body[:len(body)-1] + "X"
		}
	}
	client, _ = serveAuth(t, files, "", "", "")
	w, _ = NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	if _, err := PullImage(context.Background(), w, image); err == nil || !strings.Contains(err.Error(), "differs from its digest") {
		t.Fatalf("PullImage = %v, want a changed layer refused", err)
	}
	if left, _ := filepath.Glob(filepath.Join(w.Dir, "release-cache", ".made-*")); len(left) != 0 {
		t.Errorf("left %v behind", left)
	}
	if _, err := PullImage(context.Background(), w, "registry.example.org/team/app:latest"); err == nil {
		t.Fatal("an image without a digest was pulled")
	}
}

func TestImageFileShapes(t *testing.T) {
	sum := strings.Repeat("ab", 32)
	for name, manifest := range map[string]string{
		"block": "id: notes\nimage_file:\n  url: https://example.org/v1/image.tar\n  sha256: " + sum + "\n  size: 1234\nport: 3000\n",
		"flow":  "id: notes\nimage_file: {url: 'https://example.org/v1/image.tar', sha256: " + sum + ", size: 1234}\n",
	} {
		file, ok, err := ImageFile(manifest)
		if err != nil || !ok || file != (AppImageFile{URL: "https://example.org/v1/image.tar", SHA256: sum, Size: 1234}) {
			t.Errorf("%s: %+v %v %v", name, file, ok, err)
		}
	}
	if _, ok, err := ImageFile("id: x\nimage: a@sha256:" + sum + "\n"); ok || err != nil {
		t.Error("a manifest without image_file")
	}
	if _, _, err := ImageFile("image_file:\n  url: http://example.org/x\n  sha256: " + sum + "\n  size: 1\n"); err == nil {
		t.Error("an HTTP image file was accepted")
	}
}

const market = "https://market.example.org/"

func TestAddMarketKeepsTheCatalogAndNativeImages(t *testing.T) {
	icon, shot, image := "<svg/>", "png", "native image"
	bundle := func(manifest string, files map[string]string) string {
		raw, _ := json.Marshal(map[string]any{"manifest": manifest, "files": files})
		return string(raw)
	}
	iconPath := "h/files/" + digest(icon) + ".svg"
	shotPath := "h/files/" + digest(shot) + ".png"
	notes := bundle("id: notes\nplatform: native\nimage_file:\n  url: https://files.example.org/notes/image.tar\n  sha256: "+digest(image)+fmt.Sprintf("\n  size: %d\n", len(image)),
		map[string]string{"screenshots/a.png": shotPath})
	immich := bundle("id: immich\n", map[string]string{"screenshots/b.png": "h/files/" + digest("never") + ".png"})
	ref := func(path, body string) string {
		return fmt.Sprintf(`{"path":%q,"sha256":%q,"size":%d}`, path, digest(body), len(body))
	}
	index := `{"schema":"youeye.market-index.v1","apps":[{"id":"notes","kind":"native","name":"Notes","bundle":` +
		ref("h/apps/notes/"+digest(notes)+".json", notes) + `},{"id":"immich","kind":"container","name":"Immich","icon":"` + iconPath + `","bundle":` +
		ref("h/apps/immich/"+digest(immich)+".json", immich) + `}]}`
	pointer := `{"schema":"youeye.market.v1","name":"M","publisher":"P","sequence":1,"index":` + ref("h/index/"+digest(index)+".json", index) + `}`
	files := map[string]string{
		"market.example.org/market.json":                               pointer,
		"market.example.org/h/index/" + digest(index) + ".json":        index,
		"market.example.org/h/apps/notes/" + digest(notes) + ".json":   notes,
		"market.example.org/h/apps/immich/" + digest(immich) + ".json": immich,
		"market.example.org/" + iconPath:                               icon,
		"market.example.org/" + shotPath:                               shot,
		"files.example.org/notes/image.tar":                            image,
	}
	client, asked := serve(t, files)
	w, _ := NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	summary, err := AddMarket(context.Background(), w, market)
	if err != nil {
		t.Fatal(err)
	}
	if summary != (MarketSummary{Apps: 2, Pictures: 2, NativeImages: 1}) {
		t.Errorf("summary %+v", summary)
	}
	for _, u := range []string{market + "market.json", market + iconPath, market + shotPath, "https://files.example.org/notes/image.tar"} {
		if !w.Has(u) {
			t.Errorf("%s is not kept", u)
		}
	}
	if asked["market.example.org/h/files/"+digest("never")+".png"] != 0 {
		t.Error("a container app's screenshots were packed")
	}
	// A picture whose bytes differ from its name is refused.
	files["market.example.org/"+iconPath] = "<svg>changed</svg>"
	client, _ = serve(t, files)
	w, _ = NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	if _, err := AddMarket(context.Background(), w, market); err == nil {
		t.Fatal("a changed icon was accepted")
	}
}

func TestAddPointerKeepsWhatTheBoxReads(t *testing.T) {
	imageJSON, imageTar := `{"schema":"youeye.app-image.v1"}`, "pointer image"
	assets := []releasecache.CoreBlob{
		{Name: "standalone.tar", SHA256: digest("never"), SizeBytes: 5},
		{Name: "image.json", SHA256: digest(imageJSON), SizeBytes: int64(len(imageJSON))},
		{Name: "image.tar", SHA256: digest(imageTar), SizeBytes: int64(len(imageTar)), Release: "v1.0.0"},
	}
	build, _ := json.Marshal(map[string]any{"schema": "youeye.product-build.v1", "product": "pointer", "assets": assets})
	doc := fmt.Sprintf(`{"schema":"youeye.product-release.v1","product":"pointer","version":"1.1.0","tag":"v1.1.0","build_manifest_base64":%q}`, base64.StdEncoding.EncodeToString(build))
	pointerRepo := "https://forge.example.org/youeye/Pointer"
	files := map[string]string{
		hostPath(base + "/v1.1.0/product-release.json"): doc,
		hostPath(base + "/v1.1.0/image.json"):           imageJSON,
		hostPath(base + "/v1.0.0/image.tar"):            imageTar,
	}
	client, asked := serve(t, files)
	w, _ := NewWriter(filepath.Join(t.TempDir(), "offline"), client)
	entry := releasecache.ChannelEntry{Repository: pointerRepo, Tag: "v1.1.0", Version: "1.1.0", Document: "product-release.json", SHA256: digest(doc), DownloadBase: base,
		SteppingStones: []releasecache.SteppingStone{{Tag: "v1.0.0"}}}
	kept, err := AddPointer(context.Background(), w, entry)
	if err != nil {
		t.Fatal(err)
	}
	if kept.SteppingStones != nil {
		t.Error("the entry kept its stepping stones")
	}
	for _, u := range []string{base + "/v1.1.0/product-release.json", pointerRepo + "/releases/download/v1.1.0/product-release.json",
		base + "/v1.1.0/image.json", base + "/v1.0.0/image.tar", pointerRepo + "/releases/download/v1.0.0/image.tar"} {
		if !w.Has(u) {
			t.Errorf("%s is not kept", u)
		}
	}
	if asked[hostPath(base+"/v1.1.0/standalone.tar")] != 0 {
		t.Error("standalone.tar was downloaded")
	}
}

func TestPackWritesABundleTheInstallerAccepts(t *testing.T) {
	files, _ := release(t, "", coreBodies)
	regFiles, image, _ := registryFiles(t, "application/vnd.oci.image.layer.v1.tar+gzip")
	for k, v := range regFiles {
		files[k] = v
	}
	client, _ := serve(t, files)
	out := filepath.Join(t.TempDir(), "offline")
	media, err := Pack(context.Background(), client, Options{Repository: repo, Channel: "beta", Out: out, Images: []string{image}})
	if err != nil {
		t.Fatal(err)
	}
	if media.Bundle.Pointer != nil || media.Bundle.Market != nil || len(media.Bundle.SystemImages) != 1 {
		t.Errorf("bundle %+v", media.Bundle)
	}
	again, err := releasecache.VerifyOfflineMedia(out)
	if err != nil || again.Bundle.YouEye.Version != "0.6.1-dev.1" {
		t.Fatalf("VerifyOfflineMedia: %v", err)
	}
	if info, _ := os.Stat(filepath.Join(out, "bundle.json")); info.Mode().Perm()&0o222 != 0 {
		t.Error("bundle.json is writable")
	}
}
