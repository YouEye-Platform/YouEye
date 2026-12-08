package releasecache

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// OfficialRepository is the public YouEye repository. It is the only
// repository built into product defaults; any other one (for example a private
// development forge) is reached only because it was given at install time.
const OfficialRepository = "https://github.com/YouEye-Platform/YouEye"

// OfficialIndexHost serves copies of the official public channel indexes.
const OfficialIndexHost = "https://releases.youeye.me"

// OfficialChannels are the channels the official repository publishes, in the
// order to offer them. Dev and alpha builds stay on the development forge and
// never reach it, so it has no channel-dev or channel-alpha index; a box can
// follow those channels only from a repository given by URL.
var OfficialChannels = []string{"stable", "beta"}

// ErrChannelNotPublished refuses a channel the official repository does not
// publish. Its text is shown as it is: plain words, no URL.
var ErrChannelNotPublished = errors.New("The official source publishes Stable and Beta only. Choose one, or enter a repository URL.")

// IsOfficialRepository says whether repository is the official one (host and
// path compared without case, as GitHub does).
func IsOfficialRepository(repository string) bool {
	canonical, err := CanonicalRepository(repository)
	return err == nil && strings.EqualFold(canonical, OfficialRepository)
}

// SourceChannels lists the channels repository can be followed on: the
// official ones for the official repository, every channel for any other.
func SourceChannels(repository string) []string {
	if IsOfficialRepository(repository) {
		return append([]string(nil), OfficialChannels...)
	}
	return append([]string(nil), Channels...)
}

// CheckSourceChannel refuses a channel repository does not publish with
// ErrChannelNotPublished, before anything is read from it.
func CheckSourceChannel(repository, channel string) error {
	if !IsOfficialRepository(repository) {
		return nil
	}
	for _, published := range OfficialChannels {
		if channel == published {
			return nil
		}
	}
	return ErrChannelNotPublished
}

var repositoryPart = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]*$`)

// CanonicalRepository returns https://host/owner/repository for a repository
// URL, or an error. It accepts a trailing slash or ".git".
func CanonicalRepository(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.RawPath != "" {
		return "", fmt.Errorf("repository must be an HTTPS URL without credentials, query or fragment")
	}
	parts := strings.Split(strings.TrimSuffix(strings.TrimSuffix(u.Path, "/"), ".git"), "/")
	if len(parts) != 3 || parts[0] != "" || !repositoryPart.MatchString(parts[1]) || !repositoryPart.MatchString(parts[2]) || strings.HasSuffix(parts[1], ".") || strings.HasSuffix(parts[2], ".") {
		return "", fmt.Errorf("repository URL must identify an owner and repository")
	}
	return "https://" + strings.ToLower(u.Host) + "/" + parts[1] + "/" + parts[2], nil
}
