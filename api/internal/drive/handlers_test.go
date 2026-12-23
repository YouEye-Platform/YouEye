package drive

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The same file is read by the Control Panel's test of what it writes (control-panel/tests/drive-keeper.spec.ts).
func TestHandlerLimitsAreTheControlPanels(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "handlers.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Takes   []Handler          `json:"takes"`
		Refuses map[string]Handler `json:"refuses"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	valid := func(h Handler) error {
		c := testConfig()
		c.Handlers = []Handler{h}
		return c.Validate()
	}
	if len(cases.Takes) < 10 || len(cases.Refuses) < 10 {
		t.Fatal("the cases are missing")
	}
	for i, h := range cases.Takes {
		if err := valid(h); err != nil {
			t.Errorf("takes %d: %v", i, err)
		}
	}
	for name, h := range cases.Refuses {
		if valid(h) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// The messages are measured without the config file's own spacing.
	for _, tc := range []struct {
		bytes int
		ok    bool
	}{{32 << 10, true}, {32<<10 + 1, false}} {
		compact := `{"load":{"text":"` + strings.Repeat("a", tc.bytes-len(`{"load":{"text":""}}`)) + `"}}`
		h := cases.Takes[0]
		h.Wopi, h.Files = nil, []FileHandler{{Types: []string{"txt"}, URL: "/", By: "message",
			Message: json.RawMessage(strings.ReplaceAll(compact, ":", ":\n      "))}}
		if err := valid(h); (err == nil) != tc.ok {
			t.Errorf("messages of %d bytes: %v", tc.bytes, err)
		}
	}
}
