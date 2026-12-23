package offlinepack

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
)

// Media types a pinned image may have. The box's loader (Spine's ociimage)
// takes gzip or plain layers only.
const (
	ociIndex       = "application/vnd.oci.image.index.v1+json"
	ociManifest    = "application/vnd.oci.image.manifest.v1+json"
	dockerList     = "application/vnd.docker.distribution.manifest.list.v2+json"
	dockerManifest = "application/vnd.docker.distribution.manifest.v2+json"
)

var layerTypes = map[string]bool{
	"application/vnd.oci.image.layer.v1.tar":                  true,
	"application/vnd.oci.image.layer.v1.tar+gzip":             true,
	"application/vnd.docker.image.rootfs.diff.tar.gzip":       true,
	"application/vnd.docker.image.rootfs.diff.tar":            true,
	"application/vnd.oci.image.layer.nondistributable.v1.tar": false,
}

const jsonBlobLimit = 4 << 20

type descriptor struct {
	MediaType string `json:"mediaType"`
	Digest    string `json:"digest"`
	Size      int64  `json:"size"`
	Platform  *struct {
		OS           string `json:"os"`
		Architecture string `json:"architecture"`
	} `json:"platform,omitempty"`
}

type manifestDoc struct {
	MediaType string       `json:"mediaType"`
	Manifests []descriptor `json:"manifests"`
	Config    descriptor   `json:"config"`
	Layers    []descriptor `json:"layers"`
}

// registry reads one repository of an OCI registry anonymously.
type registry struct {
	client *http.Client
	api    string // https://<host>/v2/<name>
	token  string
}

func openRegistry(client *http.Client, host, name string) *registry {
	if host == "docker.io" {
		host = "registry-1.docker.io"
	}
	return &registry{client: client, api: "https://" + host + "/v2/" + name}
}

// get asks for path below the repository, taking an anonymous pull token when
// the registry asks for one.
func (r *registry) get(ctx context.Context, path string, accept []string) (*http.Response, error) {
	for attempt := 0; attempt < 2; attempt++ {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, r.api+path, nil)
		if err != nil {
			return nil, err
		}
		if len(accept) > 0 {
			request.Header.Set("Accept", strings.Join(accept, ", "))
		}
		if r.token != "" {
			request.Header.Set("Authorization", "Bearer "+r.token)
		}
		response, err := r.client.Do(request)
		if err != nil {
			return nil, err
		}
		if response.StatusCode == http.StatusUnauthorized && attempt == 0 {
			challenge := response.Header.Get("WWW-Authenticate")
			response.Body.Close()
			if err := r.authorize(ctx, challenge); err != nil {
				return nil, err
			}
			continue
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return nil, fmt.Errorf("%s%s: HTTP %d", r.api, path, response.StatusCode)
		}
		return response, nil
	}
	return nil, fmt.Errorf("%s%s: the registry refused an anonymous pull", r.api, path)
}

func (r *registry) authorize(ctx context.Context, challenge string) error {
	scheme, rest, _ := strings.Cut(challenge, " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return fmt.Errorf("the registry asks for %q sign-in, not a pull token", scheme)
	}
	params := map[string]string{}
	for _, part := range splitChallenge(rest) {
		key, value, ok := strings.Cut(part, "=")
		if ok {
			params[strings.ToLower(strings.TrimSpace(key))] = strings.Trim(strings.TrimSpace(value), `"`)
		}
	}
	realm, err := url.Parse(params["realm"])
	if err != nil || realm.Scheme != "https" {
		return fmt.Errorf("the registry's token address %q is not HTTPS", params["realm"])
	}
	query := realm.Query()
	for _, key := range []string{"service", "scope"} {
		if params[key] != "" {
			query.Set(key, params[key])
		}
	}
	realm.RawQuery = query.Encode()
	raw, err := releasecache.Download(ctx, r.client, realm.String(), 64<<10)
	if err != nil {
		return err
	}
	var answer struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return errors.New("the registry's pull token is not JSON")
	}
	r.token = answer.Token
	if r.token == "" {
		r.token = answer.AccessToken
	}
	if r.token == "" {
		return errors.New("the registry gave no pull token")
	}
	return nil
}

// splitChallenge splits a=b,c="d,e" at the commas outside quotes.
func splitChallenge(value string) []string {
	var parts []string
	quoted, start := false, 0
	for i, c := range value {
		switch {
		case c == '"':
			quoted = !quoted
		case c == ',' && !quoted:
			parts = append(parts, value[start:i])
			start = i + 1
		}
	}
	return append(parts, value[start:])
}

// json reads a JSON blob or manifest and checks its digest.
func (r *registry) json(ctx context.Context, path, digest string, accept []string) ([]byte, string, error) {
	response, err := r.get(ctx, path, accept)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, jsonBlobLimit+1))
	if err != nil {
		return nil, "", err
	}
	if len(raw) > jsonBlobLimit {
		return nil, "", fmt.Errorf("%s is larger than %d bytes", path, jsonBlobLimit)
	}
	if sum := sha256.Sum256(raw); "sha256:"+hex.EncodeToString(sum[:]) != digest {
		return nil, "", fmt.Errorf("%s differs from its digest", path)
	}
	return raw, response.Header.Get("Content-Type"), nil
}

var manifestTypes = []string{ociIndex, ociManifest, dockerList, dockerManifest}

// PullImage writes the OCI archive of a pinned image the way the box loads it
// (spine/internal/ociimage): an uncompressed OCI layout whose index.json names
// the pinned digest itself (a multi-platform index or one manifest), with the
// linux/amd64 manifest, its config and layers.
func PullImage(ctx context.Context, w *Writer, image string) (releasecache.Object, error) {
	key, err := releasecache.OfflineImageKey(image)
	if err != nil {
		return releasecache.Object{}, err
	}
	ref, pinned, _ := strings.Cut(image, "@")
	host, name, _ := strings.Cut(ref, "/")
	r := openRegistry(w.Client, host, name)

	top, mediaType, err := r.json(ctx, "/manifests/"+pinned, pinned, manifestTypes)
	if err != nil {
		return releasecache.Object{}, err
	}
	var doc manifestDoc
	if err := json.Unmarshal(top, &doc); err != nil {
		return releasecache.Object{}, fmt.Errorf("%s: the manifest is not JSON", image)
	}
	if doc.MediaType != "" {
		mediaType = doc.MediaType
	}
	type blob struct {
		descriptor
		raw []byte // JSON blobs, read already
	}
	blobs := []blob{{descriptor: descriptor{MediaType: mediaType, Digest: pinned, Size: int64(len(top))}, raw: top}}
	manifest := doc
	switch mediaType {
	case ociIndex, dockerList:
		var amd64 *descriptor
		for i, m := range doc.Manifests {
			if m.Platform != nil && m.Platform.OS == "linux" && m.Platform.Architecture == "amd64" {
				if amd64 != nil {
					return releasecache.Object{}, fmt.Errorf("%s lists linux/amd64 twice", image)
				}
				amd64 = &doc.Manifests[i]
			}
		}
		if amd64 == nil {
			return releasecache.Object{}, fmt.Errorf("%s has no linux/amd64 image", image)
		}
		raw, _, err := r.json(ctx, "/manifests/"+amd64.Digest, amd64.Digest, []string{ociManifest, dockerManifest})
		if err != nil {
			return releasecache.Object{}, err
		}
		if int64(len(raw)) != amd64.Size {
			return releasecache.Object{}, fmt.Errorf("%s: the linux/amd64 manifest differs from its size", image)
		}
		if err := json.Unmarshal(raw, &manifest); err != nil {
			return releasecache.Object{}, fmt.Errorf("%s: the linux/amd64 manifest is not JSON", image)
		}
		blobs = append(blobs, blob{descriptor: descriptor{MediaType: amd64.MediaType, Digest: amd64.Digest, Size: amd64.Size}, raw: raw})
	case ociManifest, dockerManifest:
	default:
		return releasecache.Object{}, fmt.Errorf("%s is a %q, not an image", image, mediaType)
	}
	if len(manifest.Layers) == 0 || manifest.Config.Digest == "" {
		return releasecache.Object{}, fmt.Errorf("%s: the manifest names no config or layers", image)
	}
	config, _, err := r.json(ctx, "/blobs/"+manifest.Config.Digest, manifest.Config.Digest, nil)
	if err != nil {
		return releasecache.Object{}, err
	}
	blobs = append(blobs, blob{descriptor: manifest.Config, raw: config})
	for _, layer := range manifest.Layers {
		if !layerTypes[layer.MediaType] {
			return releasecache.Object{}, fmt.Errorf("%s: layer %s is %q, which boxes can't load", image, layer.Digest, layer.MediaType)
		}
		blobs = append(blobs, blob{descriptor: layer})
	}

	out, err := w.TempFile()
	if err != nil {
		return releasecache.Object{}, err
	}
	path := out.Name()
	fail := func(err error) (releasecache.Object, error) {
		out.Close()
		_ = os.Remove(path)
		return releasecache.Object{}, err
	}
	tw := tar.NewWriter(out)
	now := time.Unix(0, 0)
	put := func(name string, size int64, body io.Reader) error {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: size, ModTime: now, Typeflag: tar.TypeReg, Format: tar.FormatPAX}); err != nil {
			return err
		}
		n, err := io.Copy(tw, body)
		if err == nil && n != size {
			err = fmt.Errorf("%s is %d bytes, not %d", name, n, size)
		}
		return err
	}
	layout := []byte(`{"imageLayoutVersion":"1.0.0"}`)
	index, _ := json.Marshal(map[string]any{"schemaVersion": 2, "mediaType": ociIndex,
		"manifests": []descriptor{{MediaType: mediaType, Digest: pinned, Size: int64(len(top))}}})
	if err := put("oci-layout", int64(len(layout)), bytes.NewReader(layout)); err != nil {
		return fail(err)
	}
	if err := put("index.json", int64(len(index)), bytes.NewReader(index)); err != nil {
		return fail(err)
	}
	seen := map[string]bool{}
	for _, b := range blobs {
		if seen[b.Digest] {
			continue
		}
		seen[b.Digest] = true
		hexDigest, ok := strings.CutPrefix(b.Digest, "sha256:")
		if !ok {
			return fail(fmt.Errorf("%s: blob %s is not a SHA-256", image, b.Digest))
		}
		name := "blobs/sha256/" + hexDigest
		if b.raw != nil {
			if int64(len(b.raw)) != b.Size {
				return fail(fmt.Errorf("%s: blob %s differs from its size", image, b.Digest))
			}
			if err := put(name, b.Size, bytes.NewReader(b.raw)); err != nil {
				return fail(err)
			}
			continue
		}
		response, err := r.get(ctx, "/blobs/"+b.Digest, nil)
		if err != nil {
			return fail(err)
		}
		hash := sha256.New()
		err = put(name, b.Size, io.TeeReader(io.LimitReader(response.Body, b.Size+1), hash))
		response.Body.Close()
		if err != nil {
			return fail(fmt.Errorf("%s: layer %s: %w", image, b.Digest, err))
		}
		if hex.EncodeToString(hash.Sum(nil)) != hexDigest {
			return fail(fmt.Errorf("%s: layer %s differs from its digest", image, b.Digest))
		}
		w.log("pulled %s layer %s (%d bytes)", ref, b.Digest, b.Size)
	}
	if err := tw.Close(); err != nil {
		return fail(err)
	}
	if err := out.Close(); err != nil {
		return fail(err)
	}
	return w.KeepFile(key, path)
}
