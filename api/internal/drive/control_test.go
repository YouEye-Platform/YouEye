package drive

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// What a person's request is refused with has a code the pages have words for, beside the English reason.
func TestControlRefusalsHaveACode(t *testing.T) {
	d, c, _ := testDrive(t)
	h := d.controlHandler()
	devices := "/internal/v1/people/" + c.People[0].ID + "/devices"
	refused := func(what string, wantStatus int, wantCode, method, path, body string) {
		t.Helper()
		status, out := control(t, h, method, path, body)
		reason, _ := out["error"].(string)
		if status != wantStatus || out["code"] != wantCode || reason == "" {
			t.Errorf("%s: %d %v, want %d with code %s and a reason", what, status, out, wantStatus, wantCode)
		}
	}
	refused("someone Drive doesn't have yet", http.StatusNotFound, "setting_up", "POST", "/internal/v1/people/nobody/devices", `{"name":"x"}`)
	refused("no name", http.StatusBadRequest, "bad_name", "POST", devices, `{"name":" "}`)
	refused("no such device", http.StatusNotFound, "no_such_password", "DELETE", devices+"/none", "")

	var last string
	for i := range MaxDevicesPerPerson {
		status, out := control(t, h, "POST", devices, fmt.Sprintf(`{"name":"Device %d"}`, i))
		if status != http.StatusCreated {
			t.Fatalf("device %d: %d %v", i, status, out)
		}
		last = out["device"].(map[string]any)["id"].(string)
	}
	refused("one more than a person can have", http.StatusConflict, "password_limit", "POST", devices, `{"name":"One more"}`)

	// The store can't be written: a folder is where its file goes.
	file := filepath.Join(d.StateDir, "devices.json")
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(file, "in-the-way"), 0o700); err != nil {
		t.Fatal(err)
	}
	refused("out of use, not saved", http.StatusInternalServerError, "not_saved", "DELETE", devices+"/"+last, "")
	// A password that couldn't be kept is no fault of its name.
	if status, out := control(t, h, "POST", devices, `{"name":"Phone"}`); status != http.StatusInternalServerError || out["code"] != nil {
		t.Errorf("a password that can't be saved: %d %v", status, out)
	}
}
