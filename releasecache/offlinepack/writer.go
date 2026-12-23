// Package offlinepack writes an offline installer's files (releasecache's
// youeye.offline-bundle.v1, docs/install.md "The offline installer"): one
// release and every file a fresh box would download for it, each kept under
// the exact URL its reader asks for and checked against its pin before it is
// kept. The result is the /offline folder Tools/release/offline-iso appends to
// that release's own ISO.
package offlinepack

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"

	"github.com/youeye-platform/YouEye/releasecache"
)

// Writer builds the folder: objects in the media layout
// (release-cache/objects/<MediaObjectPath>), each stored once, and the index
// that maps every URL to one of them.
type Writer struct {
	Dir     string
	Client  *http.Client
	objects map[string]releasecache.Object
	stored  map[string]int64
	// Log, when set, hears one line per file kept.
	Log func(string)
}

// NewWriter starts an empty folder at dir (which must not exist yet).
func NewWriter(dir string, client *http.Client) (*Writer, error) {
	if _, err := os.Lstat(dir); err == nil {
		return nil, fmt.Errorf("%s exists already", dir)
	}
	if err := os.MkdirAll(filepath.Join(dir, "release-cache", "objects"), 0o755); err != nil {
		return nil, err
	}
	if client == nil {
		client = http.DefaultClient
	}
	return &Writer{Dir: dir, Client: client, objects: map[string]releasecache.Object{}, stored: map[string]int64{}}, nil
}

func (w *Writer) log(format string, args ...any) {
	if w.Log != nil {
		w.Log(fmt.Sprintf(format, args...))
	}
}

// Has reports whether url is kept already.
func (w *Writer) Has(url string) bool { _, ok := w.objects[url]; return ok }

// Alias keeps the object of url under another URL as well (a reader that asks
// for the same bytes elsewhere).
func (w *Writer) Alias(url, other string) error {
	obj, ok := w.objects[url]
	if !ok {
		return fmt.Errorf("%s is not kept", url)
	}
	return w.record(other, obj)
}

func (w *Writer) record(url string, obj releasecache.Object) error {
	if old, ok := w.objects[url]; ok && old != obj {
		return fmt.Errorf("%s is kept already with other bytes", url)
	}
	w.objects[url] = obj
	return nil
}

// Download keeps url, refusing bytes whose SHA-256 or size differ from the
// pin. size 0: any size up to limit.
func (w *Writer) Download(ctx context.Context, url, sha256Hex string, size, limit int64) error {
	if obj, ok := w.objects[url]; ok {
		if obj.SHA256 != sha256Hex {
			return fmt.Errorf("%s is pinned twice with different digests", url)
		}
		return nil
	}
	if size > 0 {
		limit = size
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "youeye")
	response, err := w.Client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return releasecache.HTTPError(response.StatusCode, url)
	}
	_, err = w.keep(url, io.LimitReader(response.Body, limit+1), sha256Hex, size, limit)
	return err
}

// Fetch keeps url whatever its digest (a Market file whose pin is inside
// another file the reader checks), and returns its bytes.
func (w *Writer) Fetch(ctx context.Context, url string, limit int64) ([]byte, error) {
	raw, err := releasecache.Download(ctx, w.Client, url, limit)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	if _, err := w.keep(url, bytes.NewReader(raw), hex.EncodeToString(sum[:]), int64(len(raw)), limit); err != nil {
		return nil, err
	}
	return raw, nil
}

// TempFile is a new file inside the folder for a file made here (an image
// archive), handed to KeepFile once written: no second copy is made.
func (w *Writer) TempFile() (*os.File, error) {
	return os.CreateTemp(filepath.Join(w.Dir, "release-cache"), ".made-*")
}

// KeepFile keeps the closed file at path (from TempFile) under url, moving it
// into the objects.
func (w *Writer) KeepFile(url, path string) (releasecache.Object, error) {
	defer os.Remove(path)
	f, err := os.Open(path)
	if err != nil {
		return releasecache.Object{}, err
	}
	hash := sha256.New()
	n, err := io.Copy(hash, f)
	f.Close()
	if err != nil {
		return releasecache.Object{}, err
	}
	if n == 0 {
		return releasecache.Object{}, fmt.Errorf("%s is empty", url)
	}
	return w.place(url, path, hex.EncodeToString(hash.Sum(nil)), n)
}

// keep writes r into the objects, checking it against sha256Hex (when set) and
// size (when > 0), and records url.
func (w *Writer) keep(url string, r io.Reader, sha256Hex string, size, limit int64) (releasecache.Object, error) {
	tmp, err := w.TempFile()
	if err != nil {
		return releasecache.Object{}, err
	}
	defer os.Remove(tmp.Name())
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, hash), r)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return releasecache.Object{}, fmt.Errorf("%s: %w", url, err)
	}
	digest := hex.EncodeToString(hash.Sum(nil))
	switch {
	case n == 0 || n > limit:
		return releasecache.Object{}, fmt.Errorf("%s is empty or larger than %d bytes", url, limit)
	case size > 0 && n != size:
		return releasecache.Object{}, fmt.Errorf("%s is %d bytes, not the pinned %d", url, n, size)
	case sha256Hex != "" && digest != sha256Hex:
		return releasecache.Object{}, fmt.Errorf("%s differs from its pinned SHA-256", url)
	}
	return w.place(url, tmp.Name(), digest, n)
}

// place moves a checked file into the objects (once per digest) and records url.
func (w *Writer) place(url, path, digest string, n int64) (releasecache.Object, error) {
	obj := releasecache.Object{SHA256: digest, Bytes: n}
	if old, ok := w.objects[url]; ok && old != obj {
		return obj, fmt.Errorf("%s is kept already with other bytes", url)
	}
	if _, ok := w.stored[digest]; !ok {
		target := filepath.Join(w.Dir, "release-cache", "objects", releasecache.MediaObjectPath(digest))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return obj, err
		}
		if err := os.Rename(path, target); err != nil {
			return obj, err
		}
		if err := os.Chmod(target, 0o444); err != nil {
			return obj, err
		}
		w.stored[digest] = n
	}
	w.objects[url] = obj
	w.log("kept %s (%d bytes)", url, n)
	return obj, nil
}

// Bytes is the size of every object kept, each counted once.
func (w *Writer) Bytes() int64 {
	var total int64
	for _, n := range w.stored {
		total += n
	}
	return total
}

// Finish writes core-release.json (the exact document bytes), the index and
// bundle.json (with the index's digest and the size), then checks the folder
// the way the installer will before it installs from it.
func (w *Writer) Finish(bundle releasecache.OfflineBundle, coreRelease []byte) (releasecache.OfflineMedia, error) {
	index := releasecache.Index{Schema: "youeye.release-cache.v1", Objects: map[string]releasecache.Object{}}
	urls := make([]string, 0, len(w.objects))
	for u := range w.objects {
		urls = append(urls, u)
	}
	sort.Strings(urls)
	for _, u := range urls {
		index.Objects[u] = w.objects[u]
	}
	rawIndex, err := json.MarshalIndent(index, "", "  ")
	if err != nil {
		return releasecache.OfflineMedia{}, err
	}
	rawIndex = append(rawIndex, '\n')
	if len(rawIndex) > 1<<20 {
		return releasecache.OfflineMedia{}, fmt.Errorf("the file list is %d bytes; boxes read at most 1 MiB", len(rawIndex))
	}
	sum := sha256.Sum256(rawIndex)
	bundle.Schema = releasecache.OfflineBundleSchema
	bundle.ReleaseCacheSHA256 = hex.EncodeToString(sum[:])
	bundle.Bytes = w.Bytes()
	if bundle.Bytes > releasecache.MaxOfflineBundleBytes {
		return releasecache.OfflineMedia{}, fmt.Errorf("the offline files are %d bytes; an installation holds at most %d (leave the Market or YouEye AI out)", bundle.Bytes, releasecache.MaxOfflineBundleBytes)
	}
	rawBundle, err := json.MarshalIndent(bundle, "", "  ")
	if err != nil {
		return releasecache.OfflineMedia{}, err
	}
	rawBundle = append(rawBundle, '\n')
	for name, raw := range map[string][]byte{
		filepath.Join("release-cache", "index.json"): rawIndex,
		"core-release.json":                          coreRelease,
		"bundle.json":                                rawBundle,
	} {
		if err := os.WriteFile(filepath.Join(w.Dir, name), raw, 0o444); err != nil {
			return releasecache.OfflineMedia{}, err
		}
	}
	media, err := releasecache.VerifyOfflineMedia(w.Dir)
	if err != nil {
		return media, fmt.Errorf("the packed files do not pass the installer's check: %w", err)
	}
	if media.Bundle.YouEye.SHA256 == "" {
		return media, errors.New("the packed files name no release")
	}
	return media, nil
}

// Read returns the bytes kept under url.
func (w *Writer) Read(url string) ([]byte, error) {
	obj, ok := w.objects[url]
	if !ok {
		return nil, fmt.Errorf("%s is not kept", url)
	}
	return os.ReadFile(filepath.Join(w.Dir, "release-cache", "objects", releasecache.MediaObjectPath(obj.SHA256)))
}
