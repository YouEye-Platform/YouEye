package offlinepack

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"

	"github.com/youeye-platform/YouEye/releasecache"
)

// PointerFiles are the YouEye AI files a fresh box reads (the Control Panel's
// pointer/runtime.ts: image.json, then image.tar unless the image is loaded).
var PointerFiles = []string{"image.json", "image.tar"}

const pointerFileLimit = 2 << 30

// AddPointer keeps YouEye AI's release document and PointerFiles, under the
// URLs the Control Panel computes (releases/core-release.ts releaseAssetURL;
// an asset's release replaces the tag), and returns the entry without
// stepping stones.
func AddPointer(ctx context.Context, w *Writer, entry releasecache.ChannelEntry) (releasecache.ChannelEntry, error) {
	entry.SteppingStones = nil
	raw, err := releasecache.FetchDocument(ctx, w.Client, entry)
	if err != nil {
		return entry, err
	}
	var release struct {
		Product  string `json:"product"`
		Version  string `json:"version"`
		Tag      string `json:"tag"`
		Manifest string `json:"build_manifest_base64"`
	}
	if err := json.Unmarshal(raw, &release); err != nil {
		return entry, fmt.Errorf("YouEye AI's release document is not JSON")
	}
	if release.Product != "pointer" || release.Tag != entry.Tag || release.Version != entry.Version {
		return entry, fmt.Errorf("YouEye AI's release document names %s %s, the channel %s", release.Product, release.Version, entry.Version)
	}
	manifest, err := base64.StdEncoding.DecodeString(release.Manifest)
	if err != nil {
		return entry, fmt.Errorf("YouEye AI's build manifest: %w", err)
	}
	var build struct {
		Assets []releasecache.CoreBlob `json:"assets"`
	}
	if err := json.Unmarshal(manifest, &build); err != nil {
		return entry, fmt.Errorf("YouEye AI's build manifest is not JSON")
	}
	if _, err := w.keep(entry.DocumentURL(), bytes.NewReader(raw), entry.SHA256, int64(len(raw)), coreDocumentLimit); err != nil {
		return entry, err
	}
	blobs := []releasecache.CoreBlob{}
	for _, name := range PointerFiles {
		found := false
		for _, blob := range build.Assets {
			if blob.Name == name {
				blobs, found = append(blobs, blob), true
				break
			}
		}
		if !found {
			return entry, fmt.Errorf("YouEye AI %s has no %s", entry.Version, name)
		}
	}
	for _, blob := range blobs {
		at := releasecache.AssetURL(entry.Repository, entry.DownloadBase, entry.Tag, blob)
		if err := w.Download(ctx, at, blob.SHA256, blob.SizeBytes, pointerFileLimit); err != nil {
			return entry, err
		}
		if entry.DownloadBase != "" {
			if err := w.Alias(at, releasecache.AssetURL(entry.Repository, "", entry.Tag, blob)); err != nil {
				return entry, err
			}
		}
	}
	if entry.DownloadBase != "" {
		plain := entry
		plain.DownloadBase = ""
		if err := w.Alias(entry.DocumentURL(), plain.DocumentURL()); err != nil {
			return entry, err
		}
	}
	return entry, nil
}
