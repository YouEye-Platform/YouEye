package offlinepack

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// The official Market as a box reads it (control-panel lib/market/
// market-format.ts): market.json names the index by SHA-256, the index names
// each app's bundle, a bundle holds the app's manifest text.
var (
	marketIndexPath  = regexp.MustCompile(`^h/index/([0-9a-f]{64})\.json$`)
	marketBundlePath = regexp.MustCompile(`^h/apps/([a-z][a-z0-9-]{0,31})/([0-9a-f]{64})\.json$`)
	marketFilePath   = regexp.MustCompile(`^h/files/([0-9a-f]{64})\.(svg|png|jpg|jpeg|webp|gif)$`)
)

// Market file limits, as the box's.
const (
	marketPointerLimit = 64 << 10
	marketIndexLimit   = 4 << 20
	marketBundleLimit  = 1 << 20
	marketFileLimit    = 5 << 20
	appImageLimit      = 1 << 30
)

type hashedRef struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// MarketSummary is what AddMarket kept.
type MarketSummary struct {
	Apps, Pictures, NativeImages int
}

// AddMarket keeps the Market at address as it is now: market.json, its index,
// every app's bundle, every app's icon, the pictures of the native apps and
// the image files the native apps' manifests pin (all under their own URLs).
// A fresh box reads them while the Market can't be reached
// (lib/market/market-offline.ts).
func AddMarket(ctx context.Context, w *Writer, address string) (MarketSummary, error) {
	var summary MarketSummary
	if !strings.HasPrefix(address, "https://") || !strings.HasSuffix(address, "/") {
		return summary, fmt.Errorf("the Market address %q is not an HTTPS folder", address)
	}
	raw, err := w.Fetch(ctx, address+"market.json", marketPointerLimit)
	if err != nil {
		return summary, err
	}
	var pointer struct {
		Schema string    `json:"schema"`
		Index  hashedRef `json:"index"`
	}
	if err := json.Unmarshal(raw, &pointer); err != nil || pointer.Schema != "youeye.market.v1" {
		return summary, fmt.Errorf("%smarket.json is not a market", address)
	}
	if err := keepHashed(ctx, w, address, pointer.Index, marketIndexPath, marketIndexLimit); err != nil {
		return summary, err
	}
	index, err := readKept(w, address+pointer.Index.Path)
	if err != nil {
		return summary, err
	}
	var catalog struct {
		Apps []struct {
			ID     string     `json:"id"`
			Kind   string     `json:"kind"`
			Icon   string     `json:"icon"`
			Bundle *hashedRef `json:"bundle"`
		} `json:"apps"`
	}
	if err := json.Unmarshal(index, &catalog); err != nil {
		return summary, fmt.Errorf("the Market index is not JSON")
	}
	for _, app := range catalog.Apps {
		if app.Icon != "" {
			if err := keepPicture(ctx, w, address, app.Icon); err != nil {
				return summary, fmt.Errorf("app %s: %w", app.ID, err)
			}
			summary.Pictures++
		}
		if app.Bundle == nil {
			continue
		}
		if m := marketBundlePath.FindStringSubmatch(app.Bundle.Path); m == nil || m[1] != app.ID {
			return summary, fmt.Errorf("app %s: bundle path %q is not its own", app.ID, app.Bundle.Path)
		}
		if err := keepHashed(ctx, w, address, *app.Bundle, marketBundlePath, marketBundleLimit); err != nil {
			return summary, fmt.Errorf("app %s: %w", app.ID, err)
		}
		summary.Apps++
		if app.Kind != "native" {
			continue
		}
		rawBundle, err := readKept(w, address+app.Bundle.Path)
		if err != nil {
			return summary, err
		}
		var bundle struct {
			Manifest string            `json:"manifest"`
			Files    map[string]string `json:"files"`
		}
		if err := json.Unmarshal(rawBundle, &bundle); err != nil {
			return summary, fmt.Errorf("app %s: the bundle is not JSON", app.ID)
		}
		for _, picture := range bundle.Files {
			if err := keepPicture(ctx, w, address, picture); err != nil {
				return summary, fmt.Errorf("app %s: %w", app.ID, err)
			}
			summary.Pictures++
		}
		file, ok, err := ImageFile(bundle.Manifest)
		if err != nil {
			return summary, fmt.Errorf("app %s: %w", app.ID, err)
		}
		if !ok {
			w.log("app %s has no image file: a box downloads it when installed", app.ID)
			continue
		}
		if err := w.Download(ctx, file.URL, file.SHA256, file.Size, appImageLimit); err != nil {
			return summary, fmt.Errorf("app %s: %w", app.ID, err)
		}
		summary.NativeImages++
	}
	return summary, nil
}

func keepHashed(ctx context.Context, w *Writer, address string, ref hashedRef, pattern *regexp.Regexp, limit int64) error {
	m := pattern.FindStringSubmatch(ref.Path)
	if m == nil || m[len(m)-1] != ref.SHA256 || ref.Size <= 0 || ref.Size > limit {
		return fmt.Errorf("%q is not a market file of at most %d bytes", ref.Path, limit)
	}
	return w.Download(ctx, address+ref.Path, ref.SHA256, ref.Size, limit)
}

func keepPicture(ctx context.Context, w *Writer, address, path string) error {
	m := marketFilePath.FindStringSubmatch(path)
	if m == nil {
		return fmt.Errorf("%q is not a market picture", path)
	}
	return w.Download(ctx, address+path, m[1], 0, marketFileLimit)
}

func readKept(w *Writer, url string) ([]byte, error) {
	raw, err := w.Read(url)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != w.objects[url].SHA256 {
		return nil, fmt.Errorf("%s changed after it was kept", url)
	}
	return raw, nil
}

// AppImageFile is a manifest's image_file: the image as one release file.
type AppImageFile struct {
	URL    string
	SHA256 string
	Size   int64
}

// ImageFile reads the top-level image_file of an app manifest (YAML text) in
// the two shapes the Market writes: a block of url, sha256 and size, or the
// same as a flow mapping on one line. No image_file: ok is false.
func ImageFile(manifest string) (AppImageFile, bool, error) {
	fields := map[string]string{}
	lines := strings.Split(manifest, "\n")
	found := false
	for i, line := range lines {
		rest, ok := strings.CutPrefix(line, "image_file:")
		if !ok {
			continue
		}
		found = true
		rest = strings.TrimSpace(rest)
		if strings.HasPrefix(rest, "{") && strings.HasSuffix(rest, "}") {
			for _, part := range strings.Split(rest[1:len(rest)-1], ",") {
				key, value, _ := strings.Cut(part, ":")
				fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
			}
		} else if rest == "" {
			for _, next := range lines[i+1:] {
				if !strings.HasPrefix(next, " ") {
					break
				}
				key, value, _ := strings.Cut(strings.TrimSpace(next), ":")
				fields[key] = strings.TrimSpace(value)
			}
		} else {
			return AppImageFile{}, false, fmt.Errorf("image_file is not a mapping")
		}
		break
	}
	if !found {
		return AppImageFile{}, false, nil
	}
	unquote := func(v string) string { return strings.Trim(v, `'"`) }
	file := AppImageFile{URL: unquote(fields["url"]), SHA256: unquote(fields["sha256"])}
	size, err := strconv.ParseInt(unquote(fields["size"]), 10, 64)
	if err != nil || size <= 0 || !strings.HasPrefix(file.URL, "https://") || len(file.SHA256) != 64 {
		return AppImageFile{}, false, fmt.Errorf("image_file needs an HTTPS url, a sha256 and a size")
	}
	if _, err := hex.DecodeString(file.SHA256); err != nil {
		return AppImageFile{}, false, fmt.Errorf("image_file sha256 is not hex")
	}
	file.Size = size
	return file, true, nil
}
