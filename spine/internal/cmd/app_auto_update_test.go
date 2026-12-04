package cmd

import (
	"reflect"
	"testing"
)

func TestAutoUpdateChangeTakesOnOrOff(t *testing.T) {
	if change, _ := autoUpdateChange("on"); !reflect.DeepEqual(change, map[string]interface{}{"autoUpdate": true}) {
		t.Fatalf("on: %v", change)
	}
	if change, _ := autoUpdateChange("off"); !reflect.DeepEqual(change, map[string]interface{}{"autoUpdate": false}) {
		t.Fatalf("off: %v", change)
	}
	if _, err := autoUpdateChange("yes"); err == nil {
		t.Fatal("yes was accepted")
	}
}

func TestAutoUpdateStateSaysWhatHappens(t *testing.T) {
	if got := autoUpdateState(map[string]interface{}{"autoUpdate": true}); got != "on (when the box's automatic app updates are on)" {
		t.Fatalf("on: %q", got)
	}
	if got := autoUpdateState(map[string]interface{}{"autoUpdate": false}); got != "off: you update this app yourself" {
		t.Fatalf("off: %q", got)
	}
}
