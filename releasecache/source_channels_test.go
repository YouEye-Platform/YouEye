package releasecache

import (
	"errors"
	"slices"
	"testing"
)

func TestOfficialRepositoryPublishesStableAndBetaOnly(t *testing.T) {
	for _, official := range []string{OfficialRepository, OfficialRepository + "/", OfficialRepository + ".git", "https://GitHub.com/youeye-platform/youeye"} {
		if !IsOfficialRepository(official) {
			t.Fatalf("%s is the official repository", official)
		}
		if got := SourceChannels(official); !slices.Equal(got, []string{"stable", "beta"}) {
			t.Fatalf("SourceChannels(%s) = %v", official, got)
		}
		for _, channel := range []string{"stable", "beta"} {
			if err := CheckSourceChannel(official, channel); err != nil {
				t.Fatalf("official %s refused: %v", channel, err)
			}
		}
		for _, channel := range []string{"alpha", "dev"} {
			if err := CheckSourceChannel(official, channel); !errors.Is(err, ErrChannelNotPublished) {
				t.Fatalf("official %s: %v, want ErrChannelNotPublished", channel, err)
			}
		}
	}
	if got := ErrChannelNotPublished.Error(); got != "The official source publishes Stable and Beta only. Choose one, or enter a repository URL." {
		t.Fatalf("message %q", got)
	}
}

func TestOtherRepositoriesOfferEveryChannel(t *testing.T) {
	for _, custom := range []string{"https://forge.example/owner/YouEye", "https://github.com/someone/YouEye", "not a url"} {
		if IsOfficialRepository(custom) {
			t.Fatalf("%s is not the official repository", custom)
		}
		if got := SourceChannels(custom); !slices.Equal(got, Channels) {
			t.Fatalf("SourceChannels(%s) = %v", custom, got)
		}
		for _, channel := range Channels {
			if err := CheckSourceChannel(custom, channel); err != nil {
				t.Fatalf("%s %s refused: %v", custom, channel, err)
			}
		}
	}
	// The lists are copies: a caller cannot change what the next one gets.
	SourceChannels(OfficialRepository)[0] = "dev"
	if OfficialChannels[0] != "stable" {
		t.Fatal("SourceChannels returned the shared list")
	}
}
