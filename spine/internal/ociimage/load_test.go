package ociimage

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// --- building test archives -------------------------------------------------------------------------------

type testEntry struct {
	name string
	kind byte
	data string
	link string
	mode int64
}

func file(name, data string) testEntry {
	return testEntry{name: name, kind: tar.TypeReg, data: data, mode: 0o644}
}
func dir(name string) testEntry { return testEntry{name: name, kind: tar.TypeDir, mode: 0o755} }
func symlink(name, target string) testEntry {
	return testEntry{name: name, kind: tar.TypeSymlink, link: target, mode: 0o777}
}
func hardlink(name, target string) testEntry {
	return testEntry{name: name, kind: tar.TypeLink, link: target, mode: 0o644}
}

type testLayer struct {
	entries   []testEntry
	gzip      bool
	mediaType string
}

type testImage struct {
	layers []testLayer
	user   string
	env    []string
	cmd    []string
	labels map[string]string
	// wrap puts the manifest into an image index with an arm64 sibling.
	wrap bool
}

type builtArchive struct {
	path           string
	manifestDigest string
	indexDigest    string
	layerDigests   []string
}

func tarBytes(t *testing.T, entries []testEntry) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for _, entry := range entries {
		header := &tar.Header{Name: entry.name, Typeflag: entry.kind, Mode: entry.mode, Linkname: entry.link, Uid: 0, Gid: 0}
		if entry.kind == tar.TypeReg {
			header.Size = int64(len(entry.data))
		}
		if err := writer.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if entry.kind == tar.TypeReg {
			if _, err := writer.Write([]byte(entry.data)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func digestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func canonicalJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func buildArchive(t *testing.T, folder string, spec testImage) builtArchive {
	t.Helper()
	blobs := map[string][]byte{}
	var layerDescriptors []descriptor
	var diffIDs []string
	built := builtArchive{}
	for _, layer := range spec.layers {
		plain := tarBytes(t, layer.entries)
		stored := plain
		mediaType := mediaTypeLayerTar
		if layer.gzip {
			var buffer bytes.Buffer
			gz := gzip.NewWriter(&buffer)
			gz.Write(plain)
			gz.Close()
			stored = buffer.Bytes()
			mediaType = mediaTypeLayerGzip
		}
		if layer.mediaType != "" {
			mediaType = layer.mediaType
		}
		blobs[digestOf(stored)] = stored
		layerDescriptors = append(layerDescriptors, descriptor{MediaType: mediaType, Digest: digestOf(stored), Size: int64(len(stored))})
		diffIDs = append(diffIDs, digestOf(plain))
		built.layerDigests = append(built.layerDigests, digestOf(stored))
	}
	cmd := spec.cmd
	if cmd == nil {
		cmd = []string{"/opt/app/start"}
	}
	config := map[string]any{
		"architecture": "amd64",
		"os":           "linux",
		"created":      "2026-12-01T00:00:00Z",
		"config": map[string]any{
			"User":       spec.user,
			"Env":        spec.env,
			"Entrypoint": cmd,
			"WorkingDir": "/opt/app",
			"Labels":     spec.labels,
		},
		"rootfs": map[string]any{"type": "layers", "diff_ids": diffIDs},
	}
	configBytes := canonicalJSON(t, config)
	blobs[digestOf(configBytes)] = configBytes
	manifest := map[string]any{
		"schemaVersion": 2,
		"mediaType":     mediaTypeManifest,
		"config":        descriptor{MediaType: "application/vnd.oci.image.config.v1+json", Digest: digestOf(configBytes), Size: int64(len(configBytes))},
		"layers":        layerDescriptors,
	}
	manifestBytes := canonicalJSON(t, manifest)
	blobs[digestOf(manifestBytes)] = manifestBytes
	built.manifestDigest = digestOf(manifestBytes)
	named := descriptor{MediaType: mediaTypeManifest, Digest: digestOf(manifestBytes), Size: int64(len(manifestBytes))}
	if spec.wrap {
		other := []byte(`{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","layers":[]}`)
		blobs[digestOf(other)] = other
		nested := canonicalJSON(t, map[string]any{
			"schemaVersion": 2,
			"mediaType":     mediaTypeIndex,
			"manifests": []descriptor{
				{MediaType: mediaTypeManifest, Digest: digestOf(other), Size: int64(len(other)), Platform: &platform{Architecture: "arm64", OS: "linux"}},
				{MediaType: mediaTypeManifest, Digest: named.Digest, Size: named.Size, Platform: &platform{Architecture: "amd64", OS: "linux"}},
			},
		})
		blobs[digestOf(nested)] = nested
		named = descriptor{MediaType: mediaTypeIndex, Digest: digestOf(nested), Size: int64(len(nested))}
	}
	built.indexDigest = named.Digest
	index := canonicalJSON(t, map[string]any{"schemaVersion": 2, "mediaType": mediaTypeIndex, "manifests": []descriptor{named}})

	var outer []testEntry
	outer = append(outer, file("oci-layout", `{"imageLayoutVersion":"1.0.0"}`), file("index.json", string(index)), dir("blobs/"), dir("blobs/sha256/"))
	names := make([]string, 0, len(blobs))
	for digest := range blobs {
		names = append(names, digest)
	}
	sort.Strings(names)
	for _, digest := range names {
		outer = append(outer, file("blobs/sha256/"+strings.TrimPrefix(digest, "sha256:"), string(blobs[digest])))
	}
	built.path = filepath.Join(folder, "image.tar")
	if err := os.WriteFile(built.path, tarBytes(t, outer), 0o644); err != nil {
		t.Fatal(err)
	}
	return built
}

// --- a fake Incus image store -------------------------------------------------------------------------------

type storedImage struct {
	properties map[string]string
	config     []byte
	metadata   map[string]any
	rootfs     map[string]*tar.Header
	contents   map[string]string
}

type fakeStore struct {
	images     map[string]*storedImage
	imports    int
	deleted    []string
	importErr  error
	hideType   bool
	importedAs string
}

func newFakeStore() *fakeStore { return &fakeStore{images: map[string]*storedImage{}} }

func (s *fakeStore) FindByDigest(_ context.Context, digest string) (string, bool, error) {
	for fingerprint, image := range s.images {
		if image.properties["type"] == "oci" && image.properties[DigestProperty] == digest {
			return fingerprint, true, nil
		}
	}
	return "", false, nil
}

func (s *fakeStore) Image(_ context.Context, fingerprint string) (ImageInfo, bool, error) {
	image, ok := s.images[fingerprint]
	if !ok {
		return ImageInfo{}, false, nil
	}
	properties := map[string]string{}
	for key, value := range image.properties {
		if key == "type" && s.hideType {
			continue
		}
		properties[key] = value
	}
	return ImageInfo{Fingerprint: fingerprint, Properties: properties}, true, nil
}

func (s *fakeStore) Import(_ context.Context, metadataPath, rootfsPath string) (string, error) {
	s.imports++
	if s.importErr != nil {
		return "", s.importErr
	}
	metadataBytes, err := os.ReadFile(metadataPath)
	if err != nil {
		return "", err
	}
	rootfsBytes, err := os.ReadFile(rootfsPath)
	if err != nil {
		return "", err
	}
	image := &storedImage{rootfs: map[string]*tar.Header{}, contents: map[string]string{}}
	reader := tar.NewReader(bytes.NewReader(metadataBytes))
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		data, _ := io.ReadAll(reader)
		switch header.Name {
		case "config.json":
			image.config = data
		case "metadata.yaml":
			if err := yaml.Unmarshal(data, &image.metadata); err != nil {
				return "", err
			}
		}
	}
	image.properties = map[string]string{}
	for key, value := range image.metadata["properties"].(map[string]any) {
		image.properties[key] = value.(string)
	}
	reader = tar.NewReader(bytes.NewReader(rootfsBytes))
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		data, _ := io.ReadAll(reader)
		image.rootfs[header.Name] = header
		image.contents[header.Name] = string(data)
	}
	sum := sha256.Sum256(append(metadataBytes, rootfsBytes...))
	fingerprint := hex.EncodeToString(sum[:])
	s.images[fingerprint] = image
	if s.importedAs != "" {
		return s.importedAs, nil
	}
	return fingerprint, nil
}

func (s *fakeStore) Delete(_ context.Context, fingerprint string) error {
	s.deleted = append(s.deleted, fingerprint)
	delete(s.images, fingerprint)
	return nil
}

func testLoader(t *testing.T, store Store) *Loader {
	t.Helper()
	root := t.TempDir()
	return &Loader{
		Store:      store,
		WorkRoot:   filepath.Join(root, "work"),
		ImagesPath: filepath.Join(root, "images"),
		LockPath:   filepath.Join(root, "lock"),
		Reserve:    1 << 20,
		FreeSpace:  func(string) (uint64, string, error) { return 1 << 40, "fs", nil },
	}
}

func assertNoWorkFiles(t *testing.T, loader *Loader) {
	t.Helper()
	entries, err := os.ReadDir(loader.WorkRoot)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		t.Errorf("left behind in the work folder: %s", entry.Name())
	}
}

func assertCode(t *testing.T, err error, code string) {
	t.Helper()
	var refusal *Error
	if !errors.As(err, &refusal) || refusal.Code != code {
		t.Fatalf("error = %v, want code %s", err, code)
	}
}

var appImage = testImage{
	layers: []testLayer{
		{gzip: true, entries: []testEntry{
			dir("etc/"),
			file("etc/passwd", "root:x:0:0:root:/root:/sbin/nologin\napp:x:1000:1001:app:/home/app:/sbin/nologin\n"),
			file("etc/group", "root:x:0:\napp:x:1001:\nstaff:x:50:\n"),
			dir("usr/"), dir("usr/bin/"), file("usr/bin/tool", "base tool"),
		}},
		{entries: []testEntry{
			dir("opt/"), dir("opt/app/"),
			{name: "opt/app/start", kind: tar.TypeReg, data: "#!/bin/start", mode: 0o755},
			symlink("opt/app/current", "start"),
			hardlink("opt/app/again", "opt/app/start"),
		}},
	},
	user:   "app",
	env:    []string{"NODE_ENV=production"},
	labels: map[string]string{"org.opencontainers.image.title": "Test App", "org.opencontainers.image.version": "1.2.3"},
}

// --- tests ------------------------------------------------------------------------------------------------------

func TestLoadMatchingDigest(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	store := newFakeStore()
	loader := testLoader(t, store)
	result, err := loader.Load(context.Background(), built.path, built.manifestDigest)
	if err != nil {
		t.Fatal(err)
	}
	if result.Digest != built.manifestDigest || result.Reused || store.imports != 1 {
		t.Fatalf("result = %+v, imports = %d", result, store.imports)
	}
	image := store.images[result.Fingerprint]
	if image == nil {
		t.Fatalf("no image %s in the store", result.Fingerprint)
	}
	if image.properties["type"] != "oci" || image.properties[DigestProperty] != built.manifestDigest ||
		image.properties["oci.version"] != "1.2.3" || !strings.HasPrefix(image.properties["description"], "Test App (OCI, sha256:") {
		t.Fatalf("properties = %v", image.properties)
	}
	if image.metadata["architecture"] != "x86_64" {
		t.Fatalf("metadata = %v", image.metadata)
	}
	var spec struct {
		Process struct {
			User struct{ UID, GID uint32 }
			Args []string
			Env  []string
			Cwd  string
		}
	}
	if err := json.Unmarshal(image.config, &spec); err != nil {
		t.Fatal(err)
	}
	if spec.Process.User.UID != 1000 || spec.Process.User.GID != 1001 || spec.Process.Cwd != "/opt/app" ||
		strings.Join(spec.Process.Args, " ") != "/opt/app/start" {
		t.Fatalf("spec = %+v", spec.Process)
	}
	if strings.Join(spec.Process.Env, " ") != "NODE_ENV=production "+defaultPath {
		t.Fatalf("env = %v", spec.Process.Env)
	}
	for _, name := range []string{"./", "./etc/passwd", "./usr/bin/tool", "./opt/app/", "./opt/app/start", "./opt/app/current", "./opt/app/again"} {
		if image.rootfs[name] == nil {
			t.Errorf("the root filesystem has no %s", name)
		}
	}
	if image.rootfs["./opt/app/start"].Mode != 0o755 || image.contents["./opt/app/start"] != "#!/bin/start" {
		t.Errorf("start = %+v", image.rootfs["./opt/app/start"])
	}
	if image.rootfs["./opt/app/current"].Linkname != "start" || image.rootfs["./opt/app/again"].Linkname != "./opt/app/start" {
		t.Errorf("links: %q %q", image.rootfs["./opt/app/current"].Linkname, image.rootfs["./opt/app/again"].Linkname)
	}
	assertNoWorkFiles(t, loader)

	// The same file gives the same fingerprint (another loader, another box).
	other := newFakeStore()
	again, err := testLoader(t, other).Load(context.Background(), built.path, built.manifestDigest)
	if err != nil || again.Fingerprint != result.Fingerprint {
		t.Fatalf("second build: %+v %v, want fingerprint %s", again, err, result.Fingerprint)
	}
}

func TestLoadDigestMismatchWritesNothing(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	store := newFakeStore()
	loader := testLoader(t, store)
	wrong := "sha256:" + strings.Repeat("ab", 32)
	_, err := loader.Load(context.Background(), built.path, wrong)
	assertCode(t, err, CodeDigestMismatch)
	if store.imports != 0 {
		t.Fatal("a mismatching file was imported")
	}
	if _, err := os.Stat(loader.WorkRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the work folder was made for a mismatching file: %v", err)
	}
}

func TestLoadTruncatedFile(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	info, err := os.Stat(built.path)
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []int64{0, 700, info.Size() / 2, info.Size() - 1100} {
		if err := os.Truncate(built.path, size); err != nil {
			t.Fatal(err)
		}
		store := newFakeStore()
		loader := testLoader(t, store)
		_, err := loader.Load(context.Background(), built.path, built.manifestDigest)
		assertCode(t, err, CodeInvalidArchive)
		if store.imports != 0 {
			t.Fatalf("size %d: a cut file was imported", size)
		}
		assertNoWorkFiles(t, loader)
	}
}

func TestLoadTamperedLayerLeavesNothing(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	a, err := openArchive(built.path)
	if err != nil {
		t.Fatal(err)
	}
	place := a.files["blobs/sha256/"+strings.TrimPrefix(built.layerDigests[1], "sha256:")]
	a.Close()
	data, err := os.ReadFile(built.path)
	if err != nil {
		t.Fatal(err)
	}
	// A byte inside the second layer's file data ("#!/bin/start" → "#!/bin/stbrt").
	at := bytes.Index(data[place.offset:place.offset+place.size], []byte("#!/bin/start"))
	if at < 0 {
		t.Fatal("layer content not found")
	}
	data[place.offset+int64(at)+9] = 'b'
	if err := os.WriteFile(built.path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	store := newFakeStore()
	loader := testLoader(t, store)
	_, err = loader.Load(context.Background(), built.path, built.manifestDigest)
	assertCode(t, err, CodeInvalidArchive)
	if !strings.Contains(err.Error(), "does not match its digest") || store.imports != 0 {
		t.Fatalf("err = %v, imports = %d", err, store.imports)
	}
	assertNoWorkFiles(t, loader)
}

func TestLoadReusesImage(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	store := newFakeStore()
	loader := testLoader(t, store)
	first, err := loader.Load(context.Background(), built.path, built.manifestDigest)
	if err != nil {
		t.Fatal(err)
	}
	second, err := loader.Load(context.Background(), built.path, built.manifestDigest)
	if err != nil {
		t.Fatal(err)
	}
	if !second.Reused || second.Fingerprint != first.Fingerprint || store.imports != 1 {
		t.Fatalf("second = %+v, imports = %d", second, store.imports)
	}
	// Reuse still checks the file is the expected image first.
	_, err = loader.Load(context.Background(), built.path, "sha256:"+strings.Repeat("cd", 32))
	assertCode(t, err, CodeDigestMismatch)
	assertNoWorkFiles(t, loader)
}

func TestLoadMergesWhiteouts(t *testing.T) {
	built := buildArchive(t, t.TempDir(), testImage{layers: []testLayer{
		{entries: []testEntry{
			dir("a/"), file("a/x", "x"), file("a/y", "y"),
			dir("b/"), file("b/z", "z"), dir("b/deep/"), file("b/deep/w", "w"),
			dir("c/"), file("c/k", "k"),
			file("d", "old d"),
			dir("e/"), file("e/kept", "kept"),
		}},
		{gzip: true, entries: []testEntry{
			file("a/.wh.x", ""),
			dir("b/"), file("b/.wh..wh..opq", ""), file("b/new", "new"),
			file("c", "c is a file now"),
			file("d", "new d"),
			dir("e/"),
			file("f", "first"), file("f", "second"),
		}},
	}})
	store := newFakeStore()
	result, err := testLoader(t, store).Load(context.Background(), built.path, built.manifestDigest)
	if err != nil {
		t.Fatal(err)
	}
	image := store.images[result.Fingerprint]
	var names []string
	for name := range image.rootfs {
		names = append(names, name)
	}
	sort.Strings(names)
	want := []string{"./", "./a/", "./a/y", "./b/", "./b/new", "./c", "./d", "./e/", "./e/kept", "./f"}
	if strings.Join(names, " ") != strings.Join(want, " ") {
		t.Fatalf("root filesystem = %v, want %v", names, want)
	}
	if image.contents["./d"] != "new d" || image.contents["./c"] != "c is a file now" || image.contents["./f"] != "second" {
		t.Fatalf("contents = %v", image.contents)
	}
}

func TestLoadImageIndex(t *testing.T) {
	spec := appImage
	spec.wrap = true
	built := buildArchive(t, t.TempDir(), spec)
	for _, expect := range []string{built.indexDigest, built.manifestDigest} {
		result, err := testLoader(t, newFakeStore()).Load(context.Background(), built.path, expect)
		if err != nil {
			t.Fatalf("expect %s: %v", expect, err)
		}
		if result.Digest != built.manifestDigest {
			t.Fatalf("digest = %s, want the amd64 manifest %s", result.Digest, built.manifestDigest)
		}
	}
}

func TestLoadRefusesUnsafeLayers(t *testing.T) {
	cases := map[string]testImage{
		"climbing name":   {layers: []testLayer{{entries: []testEntry{file("../escape", "x")}}}},
		"device file":     {layers: []testLayer{{entries: []testEntry{{name: "dev/null", kind: tar.TypeChar, mode: 0o666}}}}},
		"zstd layer":      {layers: []testLayer{{entries: []testEntry{file("a", "a")}, mediaType: "application/vnd.oci.image.layer.v1.tar+zstd"}}},
		"link outside":    {layers: []testLayer{{entries: []testEntry{file("a", "a"), hardlink("b", "../a")}}}},
		"link to removed": {layers: []testLayer{{entries: []testEntry{file("a", "a"), hardlink("b", "a")}}, {entries: []testEntry{file(".wh.a", "")}}}},
		"unknown user":    {layers: []testLayer{{entries: []testEntry{file("etc/passwd", "root:x:0:0::/:/bin/sh\n")}}}, user: "nobody-here"},
		"no command":      {layers: []testLayer{{entries: []testEntry{file("a", "a")}}}, cmd: []string{}},
	}
	for name, spec := range cases {
		t.Run(name, func(t *testing.T) {
			built := buildArchive(t, t.TempDir(), spec)
			store := newFakeStore()
			loader := testLoader(t, store)
			_, err := loader.Load(context.Background(), built.path, built.manifestDigest)
			assertCode(t, err, CodeInvalidArchive)
			if store.imports != 0 {
				t.Fatal("imported")
			}
			assertNoWorkFiles(t, loader)
		})
	}
}

func TestLoadNoSpace(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	store := newFakeStore()
	loader := testLoader(t, store)
	loader.FreeSpace = func(string) (uint64, string, error) { return 1<<20 + 100, "fs", nil }
	_, err := loader.Load(context.Background(), built.path, built.manifestDigest)
	assertCode(t, err, CodeNoSpace)
	if store.imports != 0 {
		t.Fatal("imported")
	}
	assertNoWorkFiles(t, loader)
}

func TestLoadImportFailures(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)

	store := newFakeStore()
	store.importErr = errors.New("incus image import: disk full")
	loader := testLoader(t, store)
	if _, err := loader.Load(context.Background(), built.path, built.manifestDigest); err == nil || !strings.Contains(err.Error(), "disk full") {
		t.Fatalf("err = %v", err)
	}
	assertNoWorkFiles(t, loader)

	// Incus shows the image without type=oci: it is deleted again.
	store = newFakeStore()
	store.hideType = true
	loader = testLoader(t, store)
	if _, err := loader.Load(context.Background(), built.path, built.manifestDigest); err == nil {
		t.Fatal("an image Incus does not show as OCI was accepted")
	}
	if len(store.deleted) != 1 || len(store.images) != 0 {
		t.Fatalf("deleted = %v, images = %d", store.deleted, len(store.images))
	}
	assertNoWorkFiles(t, loader)

	// Incus names another fingerprint than the files hash to: that image is deleted.
	store = newFakeStore()
	store.importedAs = strings.Repeat("0", 64)
	loader = testLoader(t, store)
	if _, err := loader.Load(context.Background(), built.path, built.manifestDigest); err == nil {
		t.Fatal("a fingerprint mismatch was accepted")
	}
	if len(store.deleted) != 1 || store.deleted[0] != store.importedAs {
		t.Fatalf("deleted = %v", store.deleted)
	}
}

func TestLoadRemovesLeftovers(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	loader := testLoader(t, newFakeStore())
	leftover := filepath.Join(loader.WorkRoot, workPrefix+"cut-off")
	if err := os.MkdirAll(leftover, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(leftover, "rootfs.tar"), []byte("half"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loader.Load(context.Background(), built.path, built.manifestDigest); err != nil {
		t.Fatal(err)
	}
	assertNoWorkFiles(t, loader)
}

func TestLoadRefusesBadRequests(t *testing.T) {
	built := buildArchive(t, t.TempDir(), appImage)
	loader := testLoader(t, newFakeStore())
	for _, request := range []struct{ file, expect string }{
		{built.path, "sha256:abc"},
		{built.path, strings.TrimPrefix(built.manifestDigest, "sha256:")},
		{built.path, strings.ToUpper(built.manifestDigest)},
		{"image.tar", built.manifestDigest},
		{filepath.Dir(built.path), built.manifestDigest},
		{filepath.Join(filepath.Dir(built.path), "missing.tar"), built.manifestDigest},
	} {
		_, err := loader.Load(context.Background(), request.file, request.expect)
		assertCode(t, err, CodeInvalidRequest)
	}
}

func TestResolveUser(t *testing.T) {
	accounts := accountFiles{
		passwd: []byte("root:x:0:0::/:/bin/sh\napp:x:1000:1001::/:/bin/sh\n"),
		group:  []byte("root:x:0:\nstaff:x:50:\n"),
	}
	for user, want := range map[string][2]uint32{
		"": {0, 0}, "0": {0, 0}, "app": {1000, 1001}, "1000": {1000, 1001}, "4242": {4242, 0},
		"app:staff": {1000, 50}, "1000:7": {1000, 7}, "65532:65532": {65532, 65532},
	} {
		uid, gid, err := resolveUser(user, accounts)
		if err != nil || uid != want[0] || gid != want[1] {
			t.Errorf("resolveUser(%q) = %d, %d, %v; want %v", user, uid, gid, err, want)
		}
	}
	if _, _, err := resolveUser("app:nogroup", accounts); err == nil {
		t.Error("an unknown group was accepted")
	}
}

func TestRuntimeSpecVolumes(t *testing.T) {
	var config imageConfig
	config.Config.Entrypoint = []string{"/app"}
	config.Config.Volumes = map[string]any{"/var/lib/postgresql": map[string]any{}, "/cache": map[string]any{}}
	data, err := runtimeSpec(config, accountFiles{})
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Mounts []struct {
			Destination string   `json:"destination"`
			Type        string   `json:"type"`
			Source      string   `json:"source"`
			Options     []string `json:"options"`
		} `json:"mounts"`
	}
	if err := json.Unmarshal(data, &spec); err != nil {
		t.Fatal(err)
	}
	// umoci's defaults first, as in an image Incus pulls itself (/dev/shm among them), then each volume.
	defaults := []string{"/proc", "/dev", "/dev/pts", "/dev/shm", "/dev/mqueue", "/sys", "/sys/fs/cgroup"}
	if len(spec.Mounts) != len(defaults)+2 {
		t.Fatalf("mounts = %+v, want umoci's defaults, /cache and /var/lib/postgresql", spec.Mounts)
	}
	for i, destination := range defaults {
		if spec.Mounts[i].Destination != destination || spec.Mounts[i].Source == "none" {
			t.Errorf("mount %d = %+v, want umoci's %s", i, spec.Mounts[i], destination)
		}
	}
	if shm := spec.Mounts[3]; shm.Type != "tmpfs" || !slices.Contains(shm.Options, "mode=1777") {
		t.Errorf("/dev/shm = %+v", shm)
	}
	volumes := spec.Mounts[len(defaults):]
	if volumes[0].Destination != "/cache" || volumes[1].Destination != "/var/lib/postgresql" {
		t.Fatalf("volumes = %+v, want /cache and /var/lib/postgresql in order", volumes)
	}
	for _, mount := range volumes {
		if mount.Type != "tmpfs" || mount.Source != "none" || len(mount.Options) == 0 {
			t.Errorf("mount %+v is not an empty tmpfs", mount)
		}
	}
	config.Config.Volumes = map[string]any{"relative": map[string]any{}}
	if _, err := runtimeSpec(config, accountFiles{}); err == nil {
		t.Error("a relative volume was accepted")
	}
	config.Config.Volumes = nil
	data, err = runtimeSpec(config, accountFiles{})
	if err != nil || strings.Contains(string(data), `"source": "none"`) || !strings.Contains(string(data), `"/dev/shm"`) {
		t.Errorf("an image without volumes: %s %v", data, err)
	}
}
