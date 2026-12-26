package installer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering"
	"github.com/youeye-platform/YouEye/releasecache"
)

// An installation chosen on the installer's own screens needs no internet:
// the first start chooses and downloads the release (`youeye update core
// select`). When the review opens, and when another source or channel was
// saved, the installer asks the chosen channel in the background for what is
// worth knowing before the drive is erased. No answer changes nothing.

const (
	releaseLookupLimit = 10 * time.Second
	// maxImageManifestBytes bounds an image bundle's manifest.
	maxImageManifestBytes = 1 << 20
	firstStartInternet    = "The box needs the internet at its first start, to download the rest of YouEye."
)

// releaseVerdict is what the channel's release means for this installer.
type releaseVerdict struct {
	// State is "" (nothing to say), "downloads" or "refused".
	State string `json:"state"`
	// Text is the one sentence for the screen.
	Text string `json:"text,omitempty"`
	// Channel is set when this installer is newer than the chosen channel's
	// release: another channel of the same source that takes it.
	Channel string `json:"channel,omitempty"`
	// newer: the refusal is about an installer newer than the channel.
	newer bool
}

func (v releaseVerdict) refusal() error {
	if v.State != "refused" {
		return nil
	}
	return errors.New(v.Text)
}

// releaseLookup keeps the last answer for each source and channel. Both
// installers ask it, and an installation refuses what it refused.
type releaseLookup struct {
	bundle verifiedApplianceBundle
	client func() *http.Client
	limit  time.Duration

	mu     sync.Mutex
	serial int
	cancel context.CancelFunc
	known  map[applianceReleasePolicy]releaseVerdict
}

// newReleaseLookup returns nil for an offline installer: it carries its
// release.
func newReleaseLookup(bundle verifiedApplianceBundle, offline *offlineRelease) *releaseLookup {
	if offline != nil {
		return nil
	}
	return &releaseLookup{bundle: bundle, client: applianceHTTPClient, limit: releaseLookupLimit, known: map[applianceReleasePolicy]releaseVerdict{}}
}

// look asks about one source and channel. A newer question ends an older one.
func (l *releaseLookup) look(parent context.Context, policy applianceReleasePolicy) releaseVerdict {
	if l == nil || validateApplianceReleasePolicy(policy) != nil {
		return releaseVerdict{}
	}
	ctx, cancel := context.WithTimeout(parent, l.limit)
	defer cancel()
	l.mu.Lock()
	if l.cancel != nil {
		l.cancel()
	}
	l.serial++
	serial := l.serial
	l.cancel = cancel
	l.mu.Unlock()
	verdict, err := lookupRelease(ctx, l.client(), policy, l.bundle)
	if err == nil {
		// The refusal counts at once, before the other channels have answered.
		l.keep(policy, verdict)
		if verdict.newer {
			if channel, answered := l.fitting(ctx, policy); answered || channel != "" {
				verdict.Channel = channel
				l.mu.Lock()
				l.known[policy] = verdict
				l.mu.Unlock()
			}
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if serial == l.serial {
		l.cancel = nil
	}
	return l.known[policy]
}

// keep records an answer. A refusal said again keeps the channel found before.
func (l *releaseLookup) keep(policy applianceReleasePolicy, verdict releaseVerdict) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if before := l.known[policy]; before.Text == verdict.Text {
		verdict.Channel = before.Channel
	}
	l.known[policy] = verdict
}

// fitting is the first other channel of the same source whose release takes
// this installer; all are asked at once. answered is false when a channel gave no usable answer.
func (l *releaseLookup) fitting(ctx context.Context, policy applianceReleasePolicy) (channel string, answered bool) {
	channels := offeredChannels(policy.Repository)
	takes, failed := make([]bool, len(channels)), make([]bool, len(channels))
	var asked sync.WaitGroup
	for index, candidate := range channels {
		if candidate == policy.Channel {
			continue
		}
		other := policy
		other.Channel = candidate
		asked.Add(1)
		go func(index int, other applianceReleasePolicy) {
			defer asked.Done()
			verdict, err := lookupRelease(ctx, l.client(), other, l.bundle)
			if failed[index] = err != nil; !failed[index] {
				l.keep(other, verdict)
				takes[index] = verdict.refusal() == nil
			}
		}(index, other)
	}
	asked.Wait()
	if index := slices.Index(takes, true); index >= 0 {
		return channels[index], true
	}
	return "", !slices.Contains(failed, true)
}

// verdict is the last answer for policy, without asking.
func (l *releaseLookup) verdict(policy applianceReleasePolicy) releaseVerdict {
	if l == nil {
		return releaseVerdict{}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.known[policy]
}

// lookupRelease compares the channel's release with this installer by the
// rules the first start uses. An error means there was no usable answer.
func lookupRelease(ctx context.Context, client *http.Client, policy applianceReleasePolicy, bundle verifiedApplianceBundle) (releaseVerdict, error) {
	choice, err := releasecache.ChooseCoreRelease(releasecache.LiveDiscovery(ctx), client, policy.Repository, policy.Channel, releasecache.InstalledRelease{Fresh: true})
	if errors.Is(err, releasecache.ErrNeedsNewerReader) {
		return installerTooOld(""), nil
	}
	if err != nil {
		return releaseVerdict{}, err
	}
	for _, member := range choice.Release.Members {
		if member.Role != "appliance" {
			continue
		}
		if member.Artifact.SHA256 == bundle.ManifestSHA256 {
			return releaseVerdict{}, nil
		}
		raw, err := releasecache.Download(ctx, client, releasecache.AssetURL(policy.Repository, choice.Entry.DownloadBase, choice.Release.Tag, member.Artifact), maxImageManifestBytes)
		if err != nil {
			return releaseVerdict{}, err
		}
		if sum := sha256.Sum256(raw); hex.EncodeToString(sum[:]) != member.Artifact.SHA256 {
			return releaseVerdict{}, errors.New("the release's image manifest differs from the release")
		}
		return compareImage(raw, bundle.Manifest, policy, choice.Release.Version), nil
	}
	return releaseVerdict{}, errors.New("the release names no image")
}

func compareImage(raw []byte, media applianceBundleManifest, policy applianceReleasePolicy, version string) releaseVerdict {
	// Only what the first start needs to write the image itself; the strict
	// reader of this installer's own manifest would refuse newer fields.
	var image struct {
		ImageVersion string `json:"image_version"`
		Architecture string `json:"architecture"`
		FirmwareMode string `json:"firmware_mode"`
		DiskLayout   struct {
			Version int `json:"version"`
		} `json:"disk_layout"`
		StateSchemaMin int `json:"state_schema_min"`
		StateSchemaMax int `json:"state_schema_max"`
		DataSchemaMin  int `json:"data_schema_min"`
		DataSchemaMax  int `json:"data_schema_max"`
	}
	if json.Unmarshal(raw, &image) != nil {
		return installerTooOld(version)
	}
	offered, err := ordering.ParseVersion(image.ImageVersion)
	if err != nil {
		return installerTooOld(version)
	}
	have, err := ordering.ParseVersion(media.ImageVersion)
	if err != nil {
		return releaseVerdict{}
	}
	if ordering.CompareVersion(offered, have) <= 0 {
		return releaseVerdict{State: "refused", newer: true, Text: (&coreMediaMismatchError{
			imageVersion: media.ImageVersion, release: version, channel: policy.Channel, repository: policy.Repository, choosing: true,
		}).Error()}
	}
	if image.Architecture != runtime.GOARCH || image.FirmwareMode != media.FirmwareMode || image.DiskLayout.Version != media.DiskLayout.Version ||
		applianceStateSchema < image.StateSchemaMin || applianceStateSchema > image.StateSchemaMax ||
		applianceDataSchema < image.DataSchemaMin || applianceDataSchema > image.DataSchemaMax {
		return installerTooOld(version)
	}
	return releaseVerdict{State: "downloads", Text: "The first start downloads YouEye " + releasecache.DisplayVersion(version) + "."}
}

func installerTooOld(version string) releaseVerdict {
	release := "the current YouEye"
	if version != "" {
		release = "YouEye " + releasecache.DisplayVersion(version)
	}
	return releaseVerdict{State: "refused", Text: fmt.Sprintf(
		"This installer is too old for %s. Nothing on the drive was changed. Download the current installer and start again.", release)}
}
