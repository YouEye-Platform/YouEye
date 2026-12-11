package cmd

import (
	"fmt"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/releasecache"
)

func TestReinstallIsKnownThroughWrapsAndSaidInScreenWords(t *testing.T) {
	refusal := &releasecache.ReinstallError{Channel: "stable", Head: releasecache.CoreRelease{Version: "0.8.0"}, Minimum: "0.8.0", Installed: "0.7.0"}
	got, ok := reinstallRequired(fmt.Errorf("resolve: %w", refusal))
	if !ok || got != refusal {
		t.Fatalf("not known: %v %v", got, ok)
	}
	if _, ok := reinstallRequired(fmt.Errorf("%w: other", releasecache.ErrNoInstallableRelease)); ok {
		t.Fatal("another refusal was taken for a reinstall")
	}
	message := reinstallMessage(refusal)
	for _, want := range []string{"YouEye 0.8 needs a reinstall", "from 0.7", "install 0.8 from its installer", "restore the backup"} {
		if !strings.Contains(message, want) {
			t.Fatalf("%q lacks %q", message, want)
		}
	}
}
