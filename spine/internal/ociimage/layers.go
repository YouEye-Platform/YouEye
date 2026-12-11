package ociimage

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"path"
	"strings"
)

const (
	whiteoutPrefix = ".wh."
	whiteoutOpaque = ".wh..wh..opq"
)

// walkLayer reads one layer from the archive, calls visit for each tar entry in order, and checks the
// layer's digest (as stored) and diff_id (as a plain tar) once the whole layer has been read.
func walkLayer(ctx context.Context, a *archive, layer descriptor, diffID string, visit func(index int, header *tar.Header, body io.Reader) error) error {
	gzipped, err := layerCompression(layer.MediaType)
	if err != nil {
		return err
	}
	stored, err := a.blob(layer)
	if err != nil {
		return err
	}
	storedHash := sha256.New()
	source := io.TeeReader(stored, storedHash)
	plain := source
	if gzipped {
		reader, err := gzip.NewReader(source)
		if err != nil {
			return archiveError("layer %s is not gzip: %v", layer.Digest, err)
		}
		defer reader.Close()
		plain = reader
	}
	plainHash := sha256.New()
	hashed := io.TeeReader(plain, plainHash)
	reader := tar.NewReader(hashed)
	for index := 0; ; index++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return archiveError("layer %s is not a complete tar: %v", layer.Digest, err)
		}
		if err := visit(index, header, reader); err != nil {
			return err
		}
	}
	// The digests cover every byte, also the tar's end blocks and anything after them.
	if _, err := io.Copy(io.Discard, hashed); err != nil {
		return archiveError("layer %s: %v", layer.Digest, err)
	}
	if _, err := io.Copy(io.Discard, source); err != nil {
		return archiveError("layer %s: %v", layer.Digest, err)
	}
	if got := "sha256:" + hex.EncodeToString(storedHash.Sum(nil)); got != layer.Digest {
		return archiveError("layer %s does not match its digest", layer.Digest)
	}
	if got := "sha256:" + hex.EncodeToString(plainHash.Sum(nil)); got != diffID {
		return archiveError("layer %s does not match its diff_id %s", layer.Digest, diffID)
	}
	return nil
}

// layerEntry is one tar entry of a layer, as the first pass records it.
type layerEntry struct {
	name     string
	typeflag byte
	size     int64
	linkname string
	// keep: the entry is in the merged root filesystem.
	keep bool
	// marker: a whiteout or opaque marker, never written.
	marker bool
	// skip: not a path (the root folder, a global header); kept only so entry numbers match the layer.
	skip bool
}

// scanEntry records a layer entry for the merge; unsafe names and device files are refused.
func scanEntry(header *tar.Header) (layerEntry, bool, error) {
	name, ok := cleanPath(header.Name)
	if !ok {
		return layerEntry{}, false, archiveError("a layer holds an unsafe name %q", header.Name)
	}
	if name == "" {
		// The root folder itself: the merged tar writes its own.
		return layerEntry{}, false, nil
	}
	entry := layerEntry{name: name, typeflag: header.Typeflag, size: header.Size}
	switch header.Typeflag {
	case tar.TypeReg, tar.TypeDir, tar.TypeSymlink, tar.TypeFifo:
	case tar.TypeLink:
		target, ok := cleanPath(header.Linkname)
		if !ok || target == "" {
			return layerEntry{}, false, archiveError("hard link %s points outside the image (%q)", name, header.Linkname)
		}
		entry.linkname = target
	case tar.TypeChar, tar.TypeBlock:
		return layerEntry{}, false, archiveError("a layer holds a device file %s; images may not carry device files", name)
	case tar.TypeXGlobalHeader:
		return layerEntry{}, false, nil
	default:
		return layerEntry{}, false, archiveError("a layer holds %s of an unsupported kind %q", name, string(header.Typeflag))
	}
	base := path.Base(name)
	if strings.HasPrefix(base, whiteoutPrefix) {
		entry.marker = true
	}
	return entry, true, nil
}

// position is where a merged path comes from.
type position struct {
	layer int
	entry int
}

// merge decides which entries make up the root filesystem, as an overlay mount would: an upper layer's entry
// replaces the same path below; a whiteout (.wh.NAME) removes NAME and what it holds from the layers below; an
// opaque marker (.wh..wh..opq) hides what lower layers have in that folder; an upper non-folder hides what lower
// layers have below that path. Within one layer the last entry of a name counts. It returns where each kept path
// comes from, and checks that every kept hard link points at a kept file written before it.
func merge(layers [][]layerEntry) (map[string]position, error) {
	defined := map[string]bool{}
	nonDir := map[string]bool{}
	removed := map[string]bool{}
	opaque := map[string]bool{}
	kept := map[string]position{}

	hidden := func(name string) bool {
		if defined[name] || removed[name] {
			return true
		}
		if opaque[""] {
			return true
		}
		for i := 0; i < len(name); i++ {
			if name[i] != '/' {
				continue
			}
			ancestor := name[:i]
			if nonDir[ancestor] || removed[ancestor] || opaque[ancestor] {
				return true
			}
		}
		return false
	}

	for l := len(layers) - 1; l >= 0; l-- {
		entries := layers[l]
		last := map[string]int{}
		for i, entry := range entries {
			if !entry.skip {
				last[entry.name] = i
			}
		}
		var layerRemoved, layerOpaque, layerDefined, layerNonDir []string
		for i := range entries {
			entry := &entries[i]
			entry.keep = false
			if entry.skip || last[entry.name] != i {
				continue
			}
			if entry.marker {
				dir, base := path.Split(entry.name)
				dir = strings.TrimSuffix(dir, "/")
				if base == whiteoutOpaque {
					layerOpaque = append(layerOpaque, dir)
				} else {
					layerRemoved = append(layerRemoved, path.Join(dir, strings.TrimPrefix(base, whiteoutPrefix)))
				}
				continue
			}
			layerDefined = append(layerDefined, entry.name)
			if entry.typeflag != tar.TypeDir {
				layerNonDir = append(layerNonDir, entry.name)
			}
			if !hidden(entry.name) {
				entry.keep = true
				kept[entry.name] = position{layer: l, entry: i}
			}
		}
		// What this layer says applies to the layers below it only.
		for _, name := range layerRemoved {
			removed[name] = true
		}
		for _, name := range layerOpaque {
			opaque[name] = true
		}
		for _, name := range layerDefined {
			defined[name] = true
		}
		for _, name := range layerNonDir {
			nonDir[name] = true
		}
	}

	for l, entries := range layers {
		for i, entry := range entries {
			if !entry.keep || entry.typeflag != tar.TypeLink {
				continue
			}
			target, ok := kept[entry.linkname]
			if !ok || layers[target.layer][target.entry].typeflag != tar.TypeReg ||
				target.layer > l || (target.layer == l && target.entry > i) {
				return nil, archiveError("hard link %s points at %s, which the image does not keep as a file before it", entry.name, entry.linkname)
			}
		}
	}
	return kept, nil
}

// rootfsSize estimates the merged tar: the kept files' data in 512-byte blocks, plus 1536 bytes of headers per
// entry (a PAX header and the entry's own header).
func rootfsSize(layers [][]layerEntry) int64 {
	var size int64 = 1024
	for _, entries := range layers {
		for _, entry := range entries {
			if !entry.keep {
				continue
			}
			size += 1536
			if entry.typeflag == tar.TypeReg {
				size += (entry.size + 511) / 512 * 512
			}
		}
	}
	return size
}
