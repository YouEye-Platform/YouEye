package container

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// optionalCoreSelection reads the accepted bootstrap selection. Only a host
// without bootstrap State (a mutable host) has none; a selection that the
// release policy names must be present and valid.
func optionalCoreSelection(root string) (*releasecache.CoreRelease, string, error) {
	release, digest, err := systemupdate.ReadCoreSelection(root)
	if os.IsNotExist(err) {
		if _, statErr := os.Lstat(filepath.Join(root, "core-release.json")); os.IsNotExist(statErr) {
			policy, policyErr := systemupdate.LoadReleasePolicy(filepath.Join(root, "release-policy.json"))
			if policyErr != nil && !errors.Is(policyErr, os.ErrNotExist) {
				return nil, "", policyErr
			}
			if policyErr == nil && policy.CoreManifestSHA256 != "" {
				return nil, "", fmt.Errorf("fresh core policy requires its retained selected manifest")
			}
			return nil, "", nil
		}
	}
	if err != nil {
		return nil, "", fmt.Errorf("verify core selection: %w", err)
	}
	return &release, digest, nil
}

// InstalledIdentity is what a packaged Control Panel or UI says about itself
// in its version.json: the git tree it was built from (builds from 0.6.12 on)
// and a version.
type InstalledIdentity struct {
	Version    string `json:"version"`
	SourceTree string `json:"source_tree"`
}

// MatchesMember reports whether an installed tree with this identity is the
// release's member. The git tree decides. A tree built before 0.6.12 does not
// say its tree; it is then compared by its version with the member's build
// name, which only documents up to 0.6.12 carry.
func (i InstalledIdentity) MatchesMember(member releasecache.CoreMember) error {
	if i.SourceTree != "" {
		if i.SourceTree != member.SourceTree {
			return fmt.Errorf("installed tree was built from %.12s, the selected release member from %.12s", i.SourceTree, member.SourceTree)
		}
		return nil
	}
	if member.BuildVersion == "" {
		return fmt.Errorf("installed tree %q does not say which source tree it was built from", i.Version)
	}
	if i.Version != member.BuildVersion {
		return fmt.Errorf("installed version %q does not match selected release member %q", i.Version, member.BuildVersion)
	}
	return nil
}
