package cmd

import (
	"os"
	"strings"
	"testing"
)

const sharedFoldersFixture = `{"folders":[
	{"name":"media","pool":"default","volume":"ye-shared-media","sizeBytes":5368709120,"apps":["jellyfin","qbittorrent"],"keptBy":[],"mountedBy":[],
	 "householdAccess":{"state":"running","files":1200}},
	{"name":"books","pool":"default","volume":"ye-shared-books","sizeBytes":null,"apps":[],"keptBy":["calibre"],"mountedBy":[],
	 "householdAccess":{"state":"waiting"}},
	{"name":"archive","pool":"usb","volume":"ye-shared-archive","sizeBytes":null,"apps":[],"keptBy":[],"mountedBy":[],"available":false}]}`

func TestSharedFoldersList(t *testing.T) {
	useFakeControlPanel(t, map[string]func(string) (int, string){"GET /api/shared-folders": answer(200, sharedFoldersFixture)})
	var err error
	printed := captureStdout(t, func() { err = sharedFoldersCmd.RunE(sharedFoldersCmd, nil) })
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"media", "5.0 GB", "jellyfin, qbittorrent", "books", "size unknown", "calibre", "HOUSEHOLD ACCESS",
		"being set up (1200 files so far)", "waiting for an app that uses it to run", "archive", "not connected"} {
		if !strings.Contains(printed, want) {
			t.Fatalf("missing %q in:\n%s", want, printed)
		}
	}
}

// Delete asks first, naming the folder and its size, and sends nothing unless the answer is yes; --yes does not ask.
func TestSharedFoldersDeleteAsksFirst(t *testing.T) {
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/shared-folders":  answer(200, sharedFoldersFixture),
		"POST /api/shared-folders": answer(200, `{"status":"deleted","name":"books","sizeBytes":null}`),
	})
	t.Cleanup(func() { sharedFoldersDeleteYes, sharedFoldersInput = false, os.Stdin })

	sharedFoldersInput = strings.NewReader("n\n")
	var err error
	printed := captureStdout(t, func() { err = sharedFoldersDeleteCmd.RunE(sharedFoldersDeleteCmd, []string{"books"}) })
	if err != nil || !strings.Contains(printed, "Delete the shared folder books (size unknown) with all its files? This cannot be undone.") ||
		!strings.Contains(printed, "Nothing was deleted") {
		t.Fatalf("declined: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/shared-folders")

	sharedFoldersInput = strings.NewReader("yes\n")
	printed = captureStdout(t, func() { err = sharedFoldersDeleteCmd.RunE(sharedFoldersDeleteCmd, []string{"books"}) })
	if err != nil || !strings.Contains(printed, "Deleted the shared folder books") {
		t.Fatalf("confirmed: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/shared-folders", `POST /api/shared-folders {"action":"delete","confirm":true,"name":"books"}`)

	sharedFoldersDeleteYes, sharedFoldersInput = true, strings.NewReader("")
	printed = captureStdout(t, func() { err = sharedFoldersDeleteCmd.RunE(sharedFoldersDeleteCmd, []string{"books"}) })
	if err != nil || strings.Contains(printed, "[y/N]") {
		t.Fatalf("--yes: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/shared-folders", `POST /api/shared-folders {"action":"delete","confirm":true,"name":"books"}`)

	if err := sharedFoldersDeleteCmd.RunE(sharedFoldersDeleteCmd, []string{"photos"}); err == nil || !strings.Contains(err.Error(), "photos was not found") {
		t.Fatalf("unknown folder: %v", err)
	}
}

// A refusal from the Control Panel (an app uses it) is the command's error.
func TestSharedFoldersDeleteRefused(t *testing.T) {
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/shared-folders":  answer(200, sharedFoldersFixture),
		"POST /api/shared-folders": answer(409, `{"error":"media is used by jellyfin, qbittorrent; remove those apps first"}`),
	})
	t.Cleanup(func() { sharedFoldersDeleteYes = false })
	sharedFoldersDeleteYes = true
	var err error
	captureStdout(t, func() { err = sharedFoldersDeleteCmd.RunE(sharedFoldersDeleteCmd, []string{"media"}) })
	if err == nil || !strings.Contains(err.Error(), "remove those apps first") {
		t.Fatalf("error = %v", err)
	}
}

// access gives household access again, or with --remove takes it off; the Control Panel's answer is printed.
func TestSharedFoldersAccess(t *testing.T) {
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/shared-folders": answer(200, `{"access":[{"name":"media","pool":"default","householdAccess":{"state":"running","files":0}}]}`),
	})
	t.Cleanup(func() { sharedFoldersAccessRemove = false })
	var err error
	printed := captureStdout(t, func() { err = sharedFoldersAccessCmd.RunE(sharedFoldersAccessCmd, []string{"media"}) })
	if err != nil || !strings.Contains(printed, "Household access of media: being set up (0 files so far)") {
		t.Fatalf("give: %v\n%s", err, printed)
	}
	checkSent(t, fake, `POST /api/shared-folders {"action":"access","name":"media","remove":false}`)
	sharedFoldersAccessRemove = true
	captureStdout(t, func() { err = sharedFoldersAccessCmd.RunE(sharedFoldersAccessCmd, []string{"media"}) })
	if err != nil {
		t.Fatal(err)
	}
	checkSent(t, fake, `POST /api/shared-folders {"action":"access","name":"media","remove":true}`)
}

func TestHouseholdAccessText(t *testing.T) {
	for _, c := range []struct {
		access map[string]interface{}
		want   string
	}{
		{nil, "-"},
		{map[string]interface{}{"state": "ready"}, "ready"},
		{map[string]interface{}{"state": "failed", "error": "3 could not be changed"}, "failed: 3 could not be changed"},
		{map[string]interface{}{"state": "removing", "files": 7.0}, "being taken off (7 files so far)"},
		{map[string]interface{}{"state": "pending"}, "set up within the hour"},
		{map[string]interface{}{"state": "remove-pending"}, "taken off within the hour"},
		{map[string]interface{}{"state": "off"}, "off"},
		{map[string]interface{}{"state": "unavailable"}, "after the next YouEye update"},
	} {
		if got := householdAccessText(c.access); got != c.want {
			t.Errorf("%v: %q, want %q", c.access, got, c.want)
		}
	}
}
