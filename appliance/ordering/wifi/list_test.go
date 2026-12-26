package wifi

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"
)

func shown(l *List) []string {
	rows := []string{}
	for _, n := range l.Networks() {
		rows = append(rows, fmt.Sprintf("%s/%s/%d", n.SSID, n.Security, n.Signal))
	}
	return rows
}

// testdata/merge.json also runs against the Control Panel's copy of the rule.
func TestMergeKeepsRowsInTheirPlace(t *testing.T) {
	raw, err := os.ReadFile("testdata/merge.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name  string
		Steps []struct {
			Scan   Result
			Chosen Network
			Shown  []string
		}
	}
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatal(len(cases), err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			var l List
			for i, step := range tc.Steps {
				l.Merge(step.Scan, step.Chosen)
				if got := shown(&l); !slices.Equal(got, step.Shown) {
					t.Fatalf("scan %d: %v, want %v", i+1, got, step.Shown)
				}
			}
		})
	}
}

func TestMergeHoldsSixtyFourNetworks(t *testing.T) {
	scan := func(prefix string) Result {
		r := Result{State: "ready"}
		for i := 0; i < 64; i++ {
			r.Networks = append(r.Networks, Network{SSID: fmt.Sprintf("%s%02d", prefix, i), Security: "WPA2"})
		}
		return r
	}
	var l List
	chosen := Network{SSID: "a63", Security: "WPA2"}
	l.Merge(scan("a"), chosen)
	for i := 0; i < 2; i++ {
		l.Merge(scan("b"), chosen)
		if got := l.Networks(); len(got) != 64 || got[0].SSID != "a00" || got[63] != chosen {
			t.Fatalf("a full list changed: %d %v", len(got), got[0])
		}
	}
	l.Merge(scan("b"), chosen)
	if got := l.Networks(); len(got) != 64 || got[0] != chosen || got[1].SSID != "b00" || got[63].SSID != "b62" {
		t.Fatalf("after the third: %d %v %v", len(got), got[0], got[63])
	}
}
