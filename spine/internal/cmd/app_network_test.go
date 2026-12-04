package cmd

import (
	"reflect"
	"testing"
)

func TestLanChangeTakesOnOrOff(t *testing.T) {
	if change, err := lanChange(""); err != nil || change != nil {
		t.Fatalf("no flag: change %v, err %v", change, err)
	}
	if change, _ := lanChange("on"); !reflect.DeepEqual(change, map[string]interface{}{"lanAccess": true}) {
		t.Fatalf("on: %v", change)
	}
	if change, _ := lanChange("off"); !reflect.DeepEqual(change, map[string]interface{}{"lanAccess": false}) {
		t.Fatalf("off: %v", change)
	}
	if _, err := lanChange("yes"); err == nil {
		t.Fatal("yes was accepted")
	}
}

func TestAppNetworkLinesSayWhatTheAppReaches(t *testing.T) {
	got := appNetworkLines(map[string]interface{}{"internet": true, "lanAccess": false, "recorded": true, "reason": "Plays to\x1b[31m speakers"})
	want := [][2]string{{"Internet", "yes"}, {"Home network", "no"}, {"Why the app asks", "Plays to speakers"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("lines = %q, want %q", got, want)
	}
	old := appNetworkLines(map[string]interface{}{"internet": true, "lanAccess": true, "recorded": false})
	if old[1][1] != "yes (installed before this choice existed)" {
		t.Fatalf("old install: %q", old[1][1])
	}
	joined := appNetworkLines(map[string]interface{}{"internet": nil, "lanAccess": true, "recorded": true, "joined": true})
	if joined[0][1] != "no network of its own" || joined[1][1] != "yes: it is on your home network with its own address" {
		t.Fatalf("joined: %q", joined)
	}
}
