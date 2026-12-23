package offlinepack

import (
	"bytes"
	"context"
	"fmt"

	"github.com/youeye-platform/YouEye/releasecache"
)

// BoxRoles are the System members a fresh box downloads at first deployment;
// the others are on the installer image itself.
var BoxRoles = []string{"spine", "cp", "ui"}

// coreDocumentLimit bounds core-release.json.
const coreDocumentLimit = 1 << 20

// Core is the release a bundle installs.
type Core struct {
	Index    releasecache.ChannelIndex
	Entry    releasecache.ChannelEntry
	Release  releasecache.CoreRelease
	Document []byte
}

// ResolveCore reads the channel's head for repository and checks it is
// version when version is given (the release being promoted).
func ResolveCore(ctx context.Context, w *Writer, repository, channel, version string) (Core, error) {
	index, _, err := releasecache.FetchChannelIndex(ctx, w.Client, repository, channel)
	if err != nil {
		return Core{}, err
	}
	entry, ok := index.Products["youeye"]
	if !ok {
		return Core{}, fmt.Errorf("channel %s has no YouEye release", channel)
	}
	if version != "" && entry.Version != version {
		return Core{}, fmt.Errorf("channel %s holds %s, not %s", channel, entry.Version, version)
	}
	raw, err := releasecache.FetchDocument(ctx, w.Client, entry)
	if err != nil {
		return Core{}, err
	}
	release, _, err := releasecache.ParseCoreRelease(raw)
	if err != nil {
		return Core{}, err
	}
	if release.Tag != entry.Tag || release.Version != entry.Version {
		return Core{}, fmt.Errorf("core-release.json of %s names %s (%s), the channel index %s", entry.Tag, release.Version, release.Tag, entry.Version)
	}
	return Core{Index: index, Entry: entry, Release: release, Document: raw}, nil
}

// AddCore keeps the document and the files of BoxRoles, each under the URL a
// box computes for it: below the entry's download base when the index names
// one, and in the repository's own layout too (a box that resolved the release
// without a base looks there).
func AddCore(ctx context.Context, w *Writer, repository string, core Core) error {
	if _, err := w.keep(core.Entry.DocumentURL(), bytes.NewReader(core.Document), core.Entry.SHA256, int64(len(core.Document)), coreDocumentLimit); err != nil {
		return err
	}
	if core.Entry.DownloadBase != "" {
		plain := releasecache.ReleaseFileURL(repository, "", core.Entry.Tag, core.Entry.Document)
		if err := w.Alias(core.Entry.DocumentURL(), plain); err != nil {
			return err
		}
	}
	for _, role := range BoxRoles {
		member, ok := core.Release.Member(role)
		if !ok {
			return fmt.Errorf("%s has no %s member", core.Entry.Version, role)
		}
		blob := member.Artifact
		at := releasecache.AssetURL(repository, core.Entry.DownloadBase, core.Release.Tag, blob)
		if err := w.Download(ctx, at, blob.SHA256, blob.SizeBytes, blob.SizeBytes); err != nil {
			return fmt.Errorf("%s member: %w", role, err)
		}
		if core.Entry.DownloadBase != "" {
			if err := w.Alias(at, releasecache.AssetURL(repository, "", core.Release.Tag, blob)); err != nil {
				return err
			}
		}
	}
	return nil
}
