package ociimage

import (
	"archive/tar"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
)

// Media types the loader reads.
const (
	mediaTypeIndex          = "application/vnd.oci.image.index.v1+json"
	mediaTypeManifest       = "application/vnd.oci.image.manifest.v1+json"
	mediaTypeDockerList     = "application/vnd.docker.distribution.manifest.list.v2+json"
	mediaTypeDockerManifest = "application/vnd.docker.distribution.manifest.v2+json"
	mediaTypeLayerTar       = "application/vnd.oci.image.layer.v1.tar"
	mediaTypeLayerGzip      = "application/vnd.oci.image.layer.v1.tar+gzip"
	mediaTypeDockerTar      = "application/vnd.docker.image.rootfs.diff.tar"
	mediaTypeDockerGzip     = "application/vnd.docker.image.rootfs.diff.tar.gzip"
)

// documentLimit bounds the JSON documents read into memory (index, manifest, config).
const documentLimit = 4 << 20

type platform struct {
	Architecture string `json:"architecture"`
	OS           string `json:"os"`
}

type descriptor struct {
	MediaType   string            `json:"mediaType"`
	Digest      string            `json:"digest"`
	Size        int64             `json:"size"`
	Platform    *platform         `json:"platform,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

type indexDocument struct {
	SchemaVersion int          `json:"schemaVersion"`
	MediaType     string       `json:"mediaType"`
	Manifests     []descriptor `json:"manifests"`
}

type manifestDocument struct {
	SchemaVersion int               `json:"schemaVersion"`
	MediaType     string            `json:"mediaType"`
	Config        descriptor        `json:"config"`
	Layers        []descriptor      `json:"layers"`
	Annotations   map[string]string `json:"annotations"`
}

type imageConfig struct {
	Architecture string `json:"architecture"`
	OS           string `json:"os"`
	Created      string `json:"created"`
	Config       struct {
		User       string            `json:"User"`
		Env        []string          `json:"Env"`
		Entrypoint []string          `json:"Entrypoint"`
		Cmd        []string          `json:"Cmd"`
		WorkingDir string            `json:"WorkingDir"`
		Labels     map[string]string `json:"Labels"`
		Volumes    map[string]any    `json:"Volumes"`
	} `json:"config"`
	RootFS struct {
		Type    string   `json:"type"`
		DiffIDs []string `json:"diff_ids"`
	} `json:"rootfs"`
}

// archiveFile is a file's place inside the outer tar.
type archiveFile struct {
	offset int64
	size   int64
}

// archive is an OCI image layout in one tar ("oci-archive"), indexed once; blobs are read in place.
type archive struct {
	file  *os.File
	size  int64
	files map[string]archiveFile
}

func openArchive(name string) (*archive, error) {
	file, err := os.Open(name)
	if err != nil {
		return nil, requestError("open %s: %v", name, err)
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, requestError("read %s: %v", name, err)
	}
	if !info.Mode().IsRegular() {
		file.Close()
		return nil, requestError("%s is not a regular file", name)
	}
	a := &archive{file: file, size: info.Size(), files: map[string]archiveFile{}}
	if err := a.index(); err != nil {
		file.Close()
		return nil, err
	}
	return a, nil
}

func (a *archive) Close() error { return a.file.Close() }

// index lists the regular files of the outer tar with where their data starts. archive/tar reads
// exactly the header blocks, so the file's offset after Next is where the data begins.
func (a *archive) index() error {
	reader := tar.NewReader(a.file)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return archiveError("the file is not a complete tar archive: %v", err)
		}
		if header.Typeflag != tar.TypeReg {
			continue
		}
		name, ok := cleanPath(header.Name)
		if !ok || name == "" {
			return archiveError("the archive holds an unsafe name %q", header.Name)
		}
		offset, err := a.file.Seek(0, io.SeekCurrent)
		if err != nil {
			return fmt.Errorf("read the archive: %w", err)
		}
		if header.Size < 0 || offset+header.Size > a.size {
			return archiveError("the archive is cut short in %s", name)
		}
		a.files[name] = archiveFile{offset: offset, size: header.Size}
	}
	if len(a.files) == 0 {
		return archiveError("the file is not a tar archive")
	}
	return nil
}

// document reads a small file of the layout (oci-layout, index.json) that has no digest of its own.
func (a *archive) document(name string, into any) error {
	entry, ok := a.files[name]
	if !ok {
		return archiveError("the archive has no %s: not an OCI image archive", name)
	}
	if entry.size > documentLimit {
		return archiveError("%s is too large", name)
	}
	data, err := io.ReadAll(io.NewSectionReader(a.file, entry.offset, entry.size))
	if err != nil {
		return fmt.Errorf("read %s: %w", name, err)
	}
	if err := json.Unmarshal(data, into); err != nil {
		return archiveError("%s is not valid JSON: %v", name, err)
	}
	return nil
}

// blob is the blob a descriptor names, in place; its size must match.
func (a *archive) blob(d descriptor) (*io.SectionReader, error) {
	hexDigest, ok := digestHex(d.Digest)
	if !ok {
		return nil, archiveError("unsupported digest %q", d.Digest)
	}
	entry, found := a.files["blobs/sha256/"+hexDigest]
	if !found {
		return nil, archiveError("the archive has no blob %s", d.Digest)
	}
	if entry.size != d.Size {
		return nil, archiveError("blob %s has %d bytes, the image names %d", d.Digest, entry.size, d.Size)
	}
	return io.NewSectionReader(a.file, entry.offset, entry.size), nil
}

// readBlob reads a small blob and checks its digest.
func (a *archive) readBlob(d descriptor) ([]byte, error) {
	if d.Size > documentLimit {
		return nil, archiveError("blob %s is too large for a JSON document", d.Digest)
	}
	reader, err := a.blob(d)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, fmt.Errorf("read blob %s: %w", d.Digest, err)
	}
	if sumDigest(data) != d.Digest {
		return nil, archiveError("blob %s does not match its digest", d.Digest)
	}
	return data, nil
}

// image is what the archive's index names, resolved down to one linux/amd64 image manifest.
type image struct {
	// named is the digest index.json names (an image manifest, or an index of them).
	named string
	// manifestDigest is the image manifest's digest (named, or the linux/amd64 entry of the named index).
	manifestDigest string
	manifest       manifestDocument
	config         imageConfig
}

func (a *archive) resolve() (*image, error) {
	var layout struct {
		ImageLayoutVersion string `json:"imageLayoutVersion"`
	}
	if err := a.document("oci-layout", &layout); err != nil {
		return nil, err
	}
	if layout.ImageLayoutVersion != "1.0.0" {
		return nil, archiveError("unsupported OCI layout version %q", layout.ImageLayoutVersion)
	}
	var index indexDocument
	if err := a.document("index.json", &index); err != nil {
		return nil, err
	}
	if len(index.Manifests) != 1 {
		return nil, archiveError("the archive holds %d images; a file carries exactly one", len(index.Manifests))
	}
	named := index.Manifests[0]
	chosen := named
	if named.MediaType == mediaTypeIndex || named.MediaType == mediaTypeDockerList {
		data, err := a.readBlob(named)
		if err != nil {
			return nil, err
		}
		var nested indexDocument
		if err := json.Unmarshal(data, &nested); err != nil {
			return nil, archiveError("image index %s is not valid JSON: %v", named.Digest, err)
		}
		var matches []descriptor
		for _, candidate := range nested.Manifests {
			if candidate.Platform != nil && candidate.Platform.OS == "linux" && candidate.Platform.Architecture == "amd64" {
				matches = append(matches, candidate)
			}
		}
		if len(matches) != 1 {
			return nil, archiveError("the image index lists %d linux/amd64 images, want one", len(matches))
		}
		chosen = matches[0]
	}
	data, err := a.readBlob(chosen)
	if err != nil {
		return nil, err
	}
	var manifest manifestDocument
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil, archiveError("image manifest %s is not valid JSON: %v", chosen.Digest, err)
	}
	mediaType := manifest.MediaType
	if mediaType == "" {
		mediaType = chosen.MediaType
	}
	if manifest.SchemaVersion != 2 || (mediaType != mediaTypeManifest && mediaType != mediaTypeDockerManifest && mediaType != "") {
		return nil, archiveError("%s is not an image manifest (%s)", chosen.Digest, mediaType)
	}
	return &image{named: named.Digest, manifestDigest: chosen.Digest, manifest: manifest}, nil
}

// readConfig reads and checks the image configuration: linux/amd64, one diff_id per layer, layers we can read.
func (a *archive) readConfig(img *image) error {
	data, err := a.readBlob(img.manifest.Config)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, &img.config); err != nil {
		return archiveError("image configuration is not valid JSON: %v", err)
	}
	if img.config.OS != "linux" || img.config.Architecture != "amd64" {
		return archiveError("the image is for %s/%s; this box runs linux/amd64", img.config.OS, img.config.Architecture)
	}
	if len(img.manifest.Layers) == 0 {
		return archiveError("the image has no layers")
	}
	if len(img.config.RootFS.DiffIDs) != len(img.manifest.Layers) {
		return archiveError("the image lists %d layers and %d layer digests", len(img.manifest.Layers), len(img.config.RootFS.DiffIDs))
	}
	for i, layer := range img.manifest.Layers {
		if _, err := layerCompression(layer.MediaType); err != nil {
			return err
		}
		if _, ok := digestHex(layer.Digest); !ok {
			return archiveError("layer %d has an unsupported digest %q", i+1, layer.Digest)
		}
		if _, ok := digestHex(img.config.RootFS.DiffIDs[i]); !ok {
			return archiveError("layer %d has an unsupported diff_id %q", i+1, img.config.RootFS.DiffIDs[i])
		}
	}
	return nil
}

// layerCompression is true for a gzip layer, false for a plain tar; other kinds (zstd, foreign layers) are refused.
func layerCompression(mediaType string) (bool, error) {
	switch mediaType {
	case mediaTypeLayerTar, mediaTypeDockerTar:
		return false, nil
	case mediaTypeLayerGzip, mediaTypeDockerGzip:
		return true, nil
	}
	return false, archiveError("unsupported layer type %q (plain or gzip tar layers only)", mediaType)
}

func digestHex(digest string) (string, bool) {
	hexDigest, ok := strings.CutPrefix(digest, "sha256:")
	if !ok || len(hexDigest) != 64 {
		return "", false
	}
	if _, err := hex.DecodeString(hexDigest); err != nil || strings.ToLower(hexDigest) != hexDigest {
		return "", false
	}
	return hexDigest, true
}

func sumDigest(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// cleanPath turns a tar name into a clean relative path ("" for the root). Names that climb out are refused.
func cleanPath(name string) (string, bool) {
	trimmed := strings.TrimLeft(name, "/")
	for _, part := range strings.Split(trimmed, "/") {
		if part == ".." {
			return "", false
		}
	}
	cleaned := path.Clean("/" + trimmed)
	if cleaned == "/" {
		return "", true
	}
	return cleaned[1:], true
}
