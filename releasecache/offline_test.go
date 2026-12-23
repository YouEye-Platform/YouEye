package releasecache

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testImage = "docker.io/library/caddy@sha256:05d7be1eb161002c57802c6e55758fb833decec4de0ad085a91306d42c7dba41"

func offlineDigest(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

// writeOfflineMedia writes a bundle in the installer-media layout and returns
// its folder and the objects by URL.
func writeOfflineMedia(t *testing.T, mutate func(*OfflineBundle)) (string, map[string][]byte) {
	t.Helper()
	dir := t.TempDir()
	core := []byte(`{"schema":"youeye.core-release.v1"}`)
	imageKey, err := OfflineImageKey(testImage)
	if err != nil {
		t.Fatal(err)
	}
	objects := map[string][]byte{
		"https://github.com/YouEye-Platform/YouEye/releases/download/youeye-v0.12.0/cp-standalone.tar": []byte("control panel image"),
		"https://github.com/YouEye-Platform/YouEye/releases/download/youeye-v0.12.0/ui-standalone.tar": []byte("dashboard image"),
		imageKey: []byte("caddy archive"),
		// The same bytes under two names are stored once.
		"https://market.youeye.me/h/apps/notes/a.json": []byte("dashboard image"),
	}
	index := Index{Schema: "youeye.release-cache.v1", Objects: map[string]Object{}}
	var total int64
	stored := map[string]bool{}
	for source, body := range objects {
		d := offlineDigest(body)
		index.Objects[source] = Object{SHA256: d, Bytes: int64(len(body))}
		if !stored[d] {
			stored[d] = true
			total += int64(len(body))
			path := filepath.Join(dir, "release-cache", "objects", MediaObjectPath(d))
			os.MkdirAll(filepath.Dir(path), 0o755)
			if err := os.WriteFile(path, body, 0o444); err != nil {
				t.Fatal(err)
			}
		}
	}
	rawIndex, _ := json.Marshal(index)
	os.WriteFile(filepath.Join(dir, "release-cache", "index.json"), rawIndex, 0o444)
	os.WriteFile(filepath.Join(dir, "core-release.json"), core, 0o444)
	bundle := OfflineBundle{
		Schema: OfflineBundleSchema, Repository: OfficialRepository, Channel: "stable",
		YouEye:             ChannelEntry{Repository: OfficialRepository, Tag: "youeye-v0.12.0", Version: "0.12.0", Document: "core-release.json", SHA256: offlineDigest(core)},
		ReleaseCacheSHA256: offlineDigest(rawIndex), SystemImages: []string{testImage},
		Market: &OfflineMarket{Address: "https://market.youeye.me/"}, Bytes: total,
	}
	if mutate != nil {
		mutate(&bundle)
	}
	rawBundle, _ := json.Marshal(bundle)
	os.WriteFile(filepath.Join(dir, "bundle.json"), rawBundle, 0o444)
	return dir, objects
}

func TestOfflineMediaIsCheckedCompletely(t *testing.T) {
	dir, objects := writeOfflineMedia(t, nil)
	media, err := VerifyOfflineMedia(dir)
	if err != nil {
		t.Fatal(err)
	}
	if media.Bundle.YouEye.Version != "0.12.0" || len(media.Index.Objects) != len(objects) {
		t.Fatalf("unexpected media: %+v", media.Bundle)
	}

	t.Run("a changed object", func(t *testing.T) {
		dir, objects := writeOfflineMedia(t, nil)
		d := offlineDigest(objects[mustKey(t)])
		path := filepath.Join(dir, "release-cache", "objects", MediaObjectPath(d))
		os.Chmod(path, 0o644)
		os.WriteFile(path, []byte("caddy archivX"), 0o444)
		if _, err := VerifyOfflineMedia(dir); err == nil || !strings.Contains(err.Error(), "digest rejected") {
			t.Fatalf("a changed object passed: %v", err)
		}
	})
	t.Run("another release document", func(t *testing.T) {
		dir, _ := writeOfflineMedia(t, nil)
		os.Chmod(filepath.Join(dir, "core-release.json"), 0o644)
		os.WriteFile(filepath.Join(dir, "core-release.json"), []byte(`{"schema":"other"}`), 0o444)
		if _, err := VerifyOfflineMedia(dir); err == nil {
			t.Fatal("another document passed")
		}
	})
	t.Run("another file list", func(t *testing.T) {
		dir, _ := writeOfflineMedia(t, func(b *OfflineBundle) { b.ReleaseCacheSHA256 = strings.Repeat("0", 64) })
		if _, err := VerifyOfflineMedia(dir); err == nil {
			t.Fatal("another file list passed")
		}
	})
	t.Run("a missing image", func(t *testing.T) {
		other := "docker.io/pihole/pihole@sha256:66c798d79a95c2691f280329c3611dba1746117c61c9f331907ca35a06a52778"
		dir, _ := writeOfflineMedia(t, func(b *OfflineBundle) { b.SystemImages = append(b.SystemImages, other) })
		if _, err := VerifyOfflineMedia(dir); err == nil || !strings.Contains(err.Error(), "lack the image") {
			t.Fatalf("a missing image passed: %v", err)
		}
	})
	t.Run("a wrong size", func(t *testing.T) {
		dir, _ := writeOfflineMedia(t, func(b *OfflineBundle) { b.Bytes++ })
		if _, err := VerifyOfflineMedia(dir); err == nil {
			t.Fatal("a wrong size passed")
		}
	})
	t.Run("a writable description", func(t *testing.T) {
		dir, _ := writeOfflineMedia(t, nil)
		os.Chmod(filepath.Join(dir, "bundle.json"), 0o666)
		if _, err := VerifyOfflineMedia(dir); err == nil {
			t.Fatal("a writable description passed")
		}
	})
}

func mustKey(t *testing.T) string {
	key, err := OfflineImageKey(testImage)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func TestParseOfflineBundleRefuses(t *testing.T) {
	good := OfflineBundle{
		Schema: OfflineBundleSchema, Repository: OfficialRepository, Channel: "stable",
		YouEye:             ChannelEntry{Repository: OfficialRepository, Tag: "youeye-v0.12.0", Version: "0.12.0", Document: "core-release.json", SHA256: strings.Repeat("a", 64)},
		ReleaseCacheSHA256: strings.Repeat("b", 64), Bytes: 1,
	}
	raw, _ := json.Marshal(good)
	if _, err := ParseOfflineBundle(raw); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(*OfflineBundle){
		"schema":          func(b *OfflineBundle) { b.Schema = "youeye.offline-bundle.v2" },
		"http repository": func(b *OfflineBundle) { b.Repository = "http://example.com/r"; b.YouEye.Repository = b.Repository },
		"channel":         func(b *OfflineBundle) { b.Channel = "nightly" },
		"other repository": func(b *OfflineBundle) {
			b.YouEye.Repository = "https://example.com/other"
		},
		"stones":       func(b *OfflineBundle) { b.YouEye.SteppingStones = []SteppingStone{{Tag: "x"}} },
		"image by tag": func(b *OfflineBundle) { b.SystemImages = []string{"docker.io/library/caddy:2"} },
		"repeated":     func(b *OfflineBundle) { b.SystemImages = []string{testImage, testImage} },
		"market":       func(b *OfflineBundle) { b.Market = &OfflineMarket{Address: "https://market.youeye.me"} },
		"size":         func(b *OfflineBundle) { b.Bytes = 0 },
	}
	for name, mutate := range cases {
		b := good
		b.YouEye = good.YouEye
		mutate(&b)
		raw, _ := json.Marshal(b)
		if _, err := ParseOfflineBundle(raw); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := ParseOfflineBundle(append(raw[:len(raw)-1:len(raw)-1], []byte(`,"extra":1}`)...)); err == nil {
		t.Error("unknown field accepted")
	}
}

func TestOfflineImageKey(t *testing.T) {
	key, err := OfflineImageKey("docker.io/pihole/pihole@sha256:66c798d79a95c2691f280329c3611dba1746117c61c9f331907ca35a06a52778")
	if err != nil || key != "https://docker.io/v2/pihole/pihole/oci-archive/sha256:66c798d79a95c2691f280329c3611dba1746117c61c9f331907ca35a06a52778" {
		t.Fatalf("%q %v", key, err)
	}
	if OfflineImageDigest(testImage) != "sha256:05d7be1eb161002c57802c6e55758fb833decec4de0ad085a91306d42c7dba41" {
		t.Fatal("digest")
	}
	for _, bad := range []string{"caddy@sha256:" + strings.Repeat("a", 64), "docker.io/library/caddy:2.11", "docker.io/library/caddy@sha256:abc"} {
		if _, err := OfflineImageKey(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

// installOnState copies media the way the installer does: objects by full digest.
func installOnState(t *testing.T, media string, state string) {
	t.Helper()
	os.MkdirAll(filepath.Join(state, "release-cache", "objects"), 0o700)
	for _, name := range []string{"bundle.json", "release-cache/index.json"} {
		raw, _ := os.ReadFile(filepath.Join(media, name))
		os.WriteFile(filepath.Join(state, name), raw, 0o400)
	}
	index, err := Load(filepath.Join(media, "release-cache"))
	if err != nil {
		t.Fatal(err)
	}
	for _, obj := range index.Objects {
		raw, _ := os.ReadFile(filepath.Join(media, "release-cache", "objects", MediaObjectPath(obj.SHA256)))
		os.WriteFile(filepath.Join(state, "release-cache", "objects", obj.SHA256), raw, 0o400)
	}
}

func useOfflineDirs(t *testing.T) (string, string) {
	t.Helper()
	base := t.TempDir()
	oldState, oldData := OfflineStateDir, OfflineDataDir
	OfflineStateDir, OfflineDataDir = filepath.Join(base, "state", "offline"), filepath.Join(base, "data", "offline")
	t.Cleanup(func() { OfflineStateDir, OfflineDataDir = oldState, oldData })
	t.Setenv("YOUEYE_RELEASE_CACHE", filepath.Join(base, "no-host-cache"))
	return OfflineStateDir, OfflineDataDir
}

func TestOfflineBundleMovesToDataAndServesDownloads(t *testing.T) {
	media, objects := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, state)
	client := http.Client{Transport: Wrap(failingTransport{})}
	get := func(source string) string {
		t.Helper()
		resp, err := client.Get(source)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return string(b)
	}
	cp := "https://github.com/YouEye-Platform/YouEye/releases/download/youeye-v0.12.0/cp-standalone.tar"
	if OfflineDir() != state || get(cp) != string(objects[cp]) {
		t.Fatal("State's bundle is not read before the move")
	}
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("State's copy was kept")
	}
	if OfflineDir() != data || get(cp) != string(objects[cp]) {
		t.Fatal("Data's bundle is not read after the move")
	}
	if _, err := client.Get("https://example.com/not-in-the-bundle"); err == nil || !strings.Contains(err.Error(), "network down") {
		t.Fatalf("an unknown URL did not go to the network: %v", err)
	}
	// Moving again (nothing left on State) is harmless.
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	if err := RemoveOffline(); err != nil || OfflineDir() != "" {
		t.Fatalf("remove: %v", err)
	}
}

func TestOfflineMoveFinishesAfterAnInterruption(t *testing.T) {
	media, _ := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, state)
	// A partial copy from an earlier attempt.
	os.MkdirAll(filepath.Join(data+".partial", "release-cache"), 0o700)
	os.WriteFile(filepath.Join(data+".partial", "bundle.json"), []byte("half"), 0o600)
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	if _, err := loadMoved(data); err != nil {
		t.Fatal(err)
	}
	// Renamed, but State's copy not yet removed.
	installOnState(t, media, state)
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("State's copy was kept after the second run")
	}
}

func TestOfflineMoveRefusesAChangedObject(t *testing.T) {
	media, objects := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, state)
	d := offlineDigest(objects[mustKey(t)])
	path := filepath.Join(state, "release-cache", "objects", d)
	os.Chmod(path, 0o600)
	os.WriteFile(path, []byte("forged"), 0o400)
	if err := MoveOfflineToData(); err == nil {
		t.Fatal("a changed object was moved")
	}
	if _, err := os.Stat(data); !os.IsNotExist(err) {
		t.Fatal("Data got a bundle with a changed object")
	}
	if _, err := os.Stat(filepath.Join(state, "bundle.json")); err != nil {
		t.Fatal("State's copy was removed after a failed move")
	}
}

// loadMoved checks a moved bundle on Data like a reader would.
func loadMoved(dir string) (Index, error) {
	return Load(filepath.Join(dir, "release-cache"))
}

type failingTransport struct{}

func (failingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, &netDown{}
}

type netDown struct{}

func (*netDown) Error() string { return "network down" }

// The bundle stays while the box runs its release and goes once it runs another.
func TestOfflineBundleGoesOnceTheBoxUpdatedPastIt(t *testing.T) {
	media, _ := writeOfflineMedia(t, nil)
	state, _ := useOfflineDirs(t)
	installOnState(t, media, state)
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	bundle, err := LoadOfflineBundle(OfflineDir())
	if err != nil {
		t.Fatal(err)
	}
	if removed, err := RemoveOfflineAfterUpdate(bundle.YouEye.SHA256); removed || err != nil || OfflineDir() == "" {
		t.Fatalf("the bundle of the installed release went: %v %v", removed, err)
	}
	if removed, err := RemoveOfflineAfterUpdate(""); removed || err != nil || OfflineDir() == "" {
		t.Fatalf("an unknown installed release removed the bundle: %v %v", removed, err)
	}
	if removed, err := RemoveOfflineAfterUpdate(strings.Repeat("e", 64)); !removed || err != nil || OfflineDir() != "" {
		t.Fatalf("the bundle stayed after an update: %v %v", removed, err)
	}
	if removed, err := RemoveOfflineAfterUpdate(strings.Repeat("e", 64)); removed || err != nil {
		t.Fatalf("no bundle: %v %v", removed, err)
	}
}

// A bundle on Data that can't be read is never used: the prune removes it
// whatever the box runs.
func TestOfflineBundleThatCantBeReadGoes(t *testing.T) {
	media, _ := writeOfflineMedia(t, nil)
	_, data := useOfflineDirs(t)
	installOnState(t, media, data)
	if err := os.Chmod(filepath.Join(data, "bundle.json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "bundle.json"), []byte("{not json"), 0o400); err != nil {
		t.Fatal(err)
	}
	if removed, err := RemoveOfflineAfterUpdate(strings.Repeat("e", 64)); !removed || err != nil {
		t.Fatalf("an unreadable bundle stayed: %v %v", removed, err)
	}
	if _, err := os.Stat(data); !os.IsNotExist(err) {
		t.Fatal("Data's folder stayed")
	}
}

// A data disk kept from another installation (a reinstall) may still hold that
// installation's files: this installation's own replace them.
func TestOfflineMoveReplacesAnotherInstallationsFiles(t *testing.T) {
	media, _ := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, state)
	os.MkdirAll(filepath.Join(data, "release-cache"), 0o700)
	os.WriteFile(filepath.Join(data, "bundle.json"), []byte(`{"schema":"an older installation"}`), 0o400)
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	want, _ := os.ReadFile(filepath.Join(media, "bundle.json"))
	if got, _ := os.ReadFile(filepath.Join(data, "bundle.json")); string(got) != string(want) {
		t.Fatal("the other installation's files stayed")
	}
	if _, err := loadMoved(data); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("State's copy was kept")
	}
}

// What an interrupted copy or removal leaves is never read as a bundle, and
// the next removal takes it.
func TestOfflineLeftoversAreNeverReadAndGo(t *testing.T) {
	media, _ := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, state+".partial")
	installOnState(t, media, data+".removing")
	os.Remove(filepath.Join(data+".removing", "bundle.json"))
	if OfflineDir() != "" {
		t.Fatal("a leftover was read as the box's bundle")
	}
	if removed, err := RemoveOfflineAfterUpdate(strings.Repeat("e", 64)); removed || err != nil {
		t.Fatalf("leftovers: %v %v", removed, err)
	}
	for _, leftover := range []string{state + ".partial", data + ".removing"} {
		if _, err := os.Stat(leftover); !os.IsNotExist(err) {
			t.Fatal(leftover, "stayed")
		}
	}
}

// An offline object that can't be given whole and unchanged is a miss: the
// download goes to the network, as on any other box.
func TestDamagedOfflineObjectGoesToTheNetwork(t *testing.T) {
	media, objects := writeOfflineMedia(t, nil)
	state, _ := useOfflineDirs(t)
	installOnState(t, media, state)
	key := mustKey(t)
	path := filepath.Join(state, "release-cache", "objects", offlineDigest(objects[key]))
	os.Chmod(path, 0o600)
	os.WriteFile(path, []byte("damaged"), 0o400)
	client := http.Client{Transport: Wrap(failingTransport{})}
	if _, err := client.Get(key); err == nil || !strings.Contains(err.Error(), "network down") {
		t.Fatalf("a damaged offline object did not go to the network: %v", err)
	}
	os.Remove(path)
	if _, err := client.Get(key); err == nil || !strings.Contains(err.Error(), "network down") {
		t.Fatalf("a missing offline object did not go to the network: %v", err)
	}
}

// A damaged State copy never costs the Data copy: Data is replaced only by a
// whole, checked copy.
func TestOfflineMoveKeepsDataWhenStateIsDamaged(t *testing.T) {
	media, objects := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, data)
	if err := os.WriteFile(filepath.Join(data, "bundle.json"), append(mustRead(t, filepath.Join(media, "bundle.json")), ' '), 0o400); err != nil {
		t.Fatal(err)
	}
	installOnState(t, media, state)
	path := filepath.Join(state, "release-cache", "objects", offlineDigest(objects[mustKey(t)]))
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("damaged"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := MoveOfflineToData(); !errors.Is(err, ErrOfflineDamaged) {
		t.Fatal("a damaged State copy was not reported as damaged:", err)
	}
	if _, err := loadMoved(data); err != nil {
		t.Fatal("Data's copy went:", err)
	}
	if _, err := os.Stat(filepath.Join(data, "bundle.json")); err != nil {
		t.Fatal("Data's bundle.json went")
	}
	// What first deployment then does with the damaged copy: only State's goes.
	if err := RemoveOfflineState(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("State's damaged copy stayed")
	}
	if _, err := loadMoved(data); err != nil {
		t.Fatal("Data's copy went with State's:", err)
	}
}

// A removal cut short after its rename is finished by the next move, and a
// stale ".removing" never blocks another removal.
func TestOfflineRemovalCutShortIsFinished(t *testing.T) {
	media, _ := writeOfflineMedia(t, nil)
	state, data := useOfflineDirs(t)
	installOnState(t, media, state)
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(data, "bundle.json")); err != nil {
		t.Fatal("not moved:", err)
	}
	installOnState(t, media, state+".removing") // State's removal stopped after the rename
	if err := MoveOfflineToData(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(state + ".removing"); !os.IsNotExist(err) {
		t.Fatal("the cut-short removal was not finished")
	}
	installOnState(t, media, data+".removing")
	if err := removeDir(data); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{data, data + ".removing"} {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatal(dir, "stayed")
		}
	}
}
