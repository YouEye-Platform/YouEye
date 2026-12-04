package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

// The CP persists blocks Spine doesn't model (e.g. nested identity config)
// through PATCH /api/config. They must round-trip: persist as native yaml,
// survive unrelated edits, appear on GET, and delete on explicit null.
// Regression for the youeye-id "Repairing migrated config" log spam, whose
// root cause was PATCH silently dropping non-string unknown keys.
func TestConfigForeignBlockRoundTrip(t *testing.T) {
	defer setupTestConfig(t, "site_name: Example\ndomain: example.test\n")()
	s := testServer()

	doPatch := func(payload map[string]interface{}) *httptest.ResponseRecorder {
		body, _ := json.Marshal(payload)
		req := httptest.NewRequest("PATCH", "/api/config", bytes.NewReader(body))
		w := httptest.NewRecorder()
		s.handleYouEyeConfig(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("PATCH status = %d, body=%s", w.Code, w.Body.String())
		}
		return w
	}
	doGet := func() map[string]interface{} {
		req := httptest.NewRequest("GET", "/api/config", nil)
		w := httptest.NewRecorder()
		s.handleYouEyeConfig(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("GET status = %d, body=%s", w.Code, w.Body.String())
		}
		var out map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("GET body not JSON: %v", err)
		}
		return out
	}

	// 1. PATCH a nested foreign object.
	doPatch(map[string]interface{}{
		"identity": map[string]interface{}{"provider": "youeye-id"},
	})
	raw, _ := os.ReadFile(youeyeConfigPath)
	if !bytes.Contains(raw, []byte("identity:")) || !bytes.Contains(raw, []byte("provider: youeye-id")) {
		t.Fatalf("nested identity block not persisted as native yaml:\n%s", raw)
	}

	// 2. GET returns it.
	got := doGet()
	identity, ok := got["identity"].(map[string]interface{})
	if !ok || identity["provider"] != "youeye-id" {
		t.Fatalf("GET missing foreign identity block: %v", got["identity"])
	}

	// 3. Unrelated PATCH (string key → Extra path) preserves it.
	doPatch(map[string]interface{}{"site_name": "Renamed"})
	raw, _ = os.ReadFile(youeyeConfigPath)
	if !bytes.Contains(raw, []byte("provider: youeye-id")) {
		t.Fatalf("identity block lost on unrelated edit:\n%s", raw)
	}
	if !bytes.Contains(raw, []byte("Renamed")) {
		t.Fatalf("unrelated edit not applied:\n%s", raw)
	}

	// 4. Explicit null deletes the foreign key.
	doPatch(map[string]interface{}{"identity": nil})
	raw, _ = os.ReadFile(youeyeConfigPath)
	if bytes.Contains(raw, []byte("identity:")) && bytes.Contains(raw, []byte("provider: youeye-id")) {
		t.Fatalf("identity block not deleted on explicit null:\n%s", raw)
	}
	got = doGet()
	if _, present := got["identity"]; present {
		t.Fatalf("deleted foreign key still returned on GET: %v", got["identity"])
	}
}

// The box's repository and channel live only in protected State. Retired
// release keys sent through PATCH /api/config are ignored, never stored.
func TestConfigPATCHIgnoresRetiredReleaseKeys(t *testing.T) {
	defer setupTestConfig(t, "site_name: Example\n")()
	s := testServer()
	body := `{"site_name":"Kept","release_source":{"repo_url":"https://forge.example.org/acme/YouEye"},"release_branch":"dev","repo_url":"https://evil.example/x/YouEye","release_channels":{"default":{"branch":"main"}}}`
	req := httptest.NewRequest("PATCH", "/api/config", bytes.NewReader([]byte(body)))
	w := httptest.NewRecorder()
	s.handleYouEyeConfig(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("PATCH status = %d, body=%s", w.Code, w.Body.String())
	}
	raw, _ := os.ReadFile(youeyeConfigPath)
	if !bytes.Contains(raw, []byte("Kept")) {
		t.Fatalf("unrelated edit not applied:\n%s", raw)
	}
	for _, key := range []string{"release_source", "release_branch", "repo_url", "release_channels", "forge.example.org", "evil.example"} {
		if bytes.Contains(raw, []byte(key)) {
			t.Fatalf("retired release key %s persisted:\n%s", key, raw)
		}
	}
	w = httptest.NewRecorder()
	s.handleYouEyeConfig(w, httptest.NewRequest("GET", "/api/config", nil))
	var got map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"release_source", "release_branch", "release_channels"} {
		if _, ok := got[key]; ok {
			t.Fatalf("GET still reports %s: %v", key, got)
		}
	}
}

// The box's time zone is a top-level key, refused when Go doesn't know it; the automatic-update block round-trips
// as a foreign block beside the others, and one the nightly job could not use is refused.
func TestConfigTimezoneAndUpdatesBlock(t *testing.T) {
	defer setupTestConfig(t, "site_name: Example\nidentity:\n  provider: youeye-id\nbackup:\n  enabled: true\n")()
	s := testServer()
	patch := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		s.handleYouEyeConfig(w, httptest.NewRequest("PATCH", "/api/config", bytes.NewReader([]byte(body))))
		return w
	}
	if w := patch(`{"timezone":"Australia/Melbourne","updates":{"system":false,"window":{"start":"02:00","end":"04:30"}}}`); w.Code != http.StatusOK {
		t.Fatalf("PATCH status = %d, body=%s", w.Code, w.Body.String())
	}
	if w := patch(`{"site_name":"Renamed"}`); w.Code != http.StatusOK {
		t.Fatalf("PATCH status = %d", w.Code)
	}
	raw, _ := os.ReadFile(youeyeConfigPath)
	for _, want := range []string{"timezone: Australia/Melbourne", "updates:", "system: false", "start: \"02:00\"", "provider: youeye-id", "backup:", "Renamed"} {
		if !bytes.Contains(raw, []byte(want)) {
			t.Fatalf("%q missing after two saves:\n%s", want, raw)
		}
	}
	if bytes.Contains(raw, []byte("extra:")) {
		t.Fatalf("the time zone went to extra:\n%s", raw)
	}
	w := httptest.NewRecorder()
	s.handleYouEyeConfig(w, httptest.NewRequest("GET", "/api/config", nil))
	var got map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["timezone"] != "Australia/Melbourne" || got["updates"].(map[string]interface{})["system"] != false {
		t.Fatalf("GET: %v", got)
	}
	for _, bad := range []string{`{"timezone":"Mars/Olympus"}`, `{"timezone":"Local"}`, `{"timezone":5}`,
		`{"updates":{"window":{"start":"03:00","end":"03:00"}}}`, `{"updates":{"system":"yes"}}`, `{"updates":{"nightly":true}}`} {
		if w := patch(bad); w.Code != http.StatusBadRequest {
			t.Fatalf("%s: status %d", bad, w.Code)
		}
	}
	raw2, _ := os.ReadFile(youeyeConfigPath)
	if !bytes.Equal(raw, raw2) {
		t.Fatalf("a refused PATCH changed the file:\n%s", raw2)
	}
	// An empty zone clears it (UTC).
	if w := patch(`{"timezone":""}`); w.Code != http.StatusOK {
		t.Fatalf("clear: %d", w.Code)
	}
	raw, _ = os.ReadFile(youeyeConfigPath)
	if bytes.Contains(raw, []byte("timezone:")) {
		t.Fatalf("zone not cleared:\n%s", raw)
	}
}
