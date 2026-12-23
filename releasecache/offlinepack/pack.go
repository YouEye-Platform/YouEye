package offlinepack

import (
	"context"
	"fmt"
	"net/http"

	"github.com/youeye-platform/YouEye/releasecache"
)

// Options say what Pack packs.
type Options struct {
	// Repository and Channel: the box follows them; the channel's YouEye
	// head is the release packed.
	Repository, Channel string
	// Version, when set, must be the channel's head (the release promoted).
	Version string
	// Out is the folder written; it must not exist.
	Out string
	// Images are the system images a fresh box makes containers from, pinned
	// by digest (the release's control-panel/src/lib/infrastructure/
	// system-images.ts; PostgreSQL's newest major only).
	Images []string
	// Market is the address of the Market carried ("" for none).
	Market string
	// NoPointer leaves YouEye AI out.
	NoPointer bool
	Log       func(string)
}

// Pack writes the offline installer's files for the channel's release and
// checks them the way the installer will.
func Pack(ctx context.Context, client *http.Client, opts Options) (releasecache.OfflineMedia, error) {
	w, err := NewWriter(opts.Out, client)
	if err != nil {
		return releasecache.OfflineMedia{}, err
	}
	w.Log = opts.Log
	core, err := ResolveCore(ctx, w, opts.Repository, opts.Channel, opts.Version)
	if err != nil {
		return releasecache.OfflineMedia{}, err
	}
	if core.Entry.Repository != opts.Repository {
		return releasecache.OfflineMedia{}, fmt.Errorf("the channel names YouEye in %s, not %s", core.Entry.Repository, opts.Repository)
	}
	w.log("packing YouEye %s (%s)", core.Entry.Version, opts.Channel)
	if err := AddCore(ctx, w, opts.Repository, core); err != nil {
		return releasecache.OfflineMedia{}, err
	}
	entry := core.Entry
	entry.SteppingStones = nil
	bundle := releasecache.OfflineBundle{Repository: opts.Repository, Channel: opts.Channel, YouEye: entry}
	if pointer, ok := core.Index.Products["pointer"]; ok && !opts.NoPointer {
		kept, err := AddPointer(ctx, w, pointer)
		if err != nil {
			return releasecache.OfflineMedia{}, fmt.Errorf("YouEye AI: %w", err)
		}
		bundle.Pointer = &kept
	}
	for _, image := range opts.Images {
		if _, err := PullImage(ctx, w, image); err != nil {
			return releasecache.OfflineMedia{}, err
		}
		bundle.SystemImages = append(bundle.SystemImages, image)
	}
	if opts.Market != "" {
		summary, err := AddMarket(ctx, w, opts.Market)
		if err != nil {
			return releasecache.OfflineMedia{}, fmt.Errorf("Market: %w", err)
		}
		w.log("Market: %d apps, %d pictures, %d native app images", summary.Apps, summary.Pictures, summary.NativeImages)
		bundle.Market = &releasecache.OfflineMarket{Address: opts.Market}
	}
	return w.Finish(bundle, core.Document)
}
