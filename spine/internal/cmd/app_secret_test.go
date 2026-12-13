package cmd

import (
	"errors"
	"strings"
	"testing"
)

func TestAppSecretGenerateStopsWithoutYes(t *testing.T) {
	called := false
	post := func(string, map[string]interface{}) error { called = true; return nil }
	_, err := generateAppSecret("open-webui", "admin_password", false, post)
	if err == nil || called {
		t.Fatalf("without --yes: err = %v, called = %v", err, called)
	}
	for _, want := range []string{"unreadable", "backup", "--yes"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("the refusal %q does not say %q", err, want)
		}
	}
}

func TestAppSecretGenerateChecksArguments(t *testing.T) {
	post := func(string, map[string]interface{}) error { t.Fatal("nothing may be sent"); return nil }
	for _, args := range [][2]string{{"Open WebUI", "admin_password"}, {"../x", "a"}, {"open-webui", "Admin"}, {"open-webui", "../x"},
		{"open-webui", strings.Repeat("a", 41)}, {"open-webui", ""}} {
		if _, err := generateAppSecret(args[0], args[1], true, post); err == nil {
			t.Fatalf("%q %q was accepted", args[0], args[1])
		}
	}
}

func TestAppSecretGenerateAsksTheControlPanel(t *testing.T) {
	var gotPath string
	var gotBody map[string]interface{}
	post := func(path string, body map[string]interface{}) error { gotPath, gotBody = path, body; return nil }
	message, err := generateAppSecret("open-webui", "admin_password", true, post)
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/api/apps/open-webui/secrets" || len(gotBody) != 1 || gotBody["generate"] != "admin_password" {
		t.Fatalf("sent %s %v", gotPath, gotBody)
	}
	if !strings.Contains(message, "Generated the secret admin_password of open-webui") || !strings.Contains(message, "youeye app update open-webui") ||
		!strings.Contains(message, "not shown") {
		t.Fatalf("message = %q", message)
	}
	// The Control Panel's refusal (it exists, it is not declared) is the command's error, unchanged.
	refusal := errors.New("The secret admin_password of open-webui has a value already; YouEye never replaces one")
	if _, err := generateAppSecret("open-webui", "admin_password", true, func(string, map[string]interface{}) error { return refusal }); err != refusal {
		t.Fatalf("err = %v", err)
	}
}

func TestAppSecretGenerateIsACommand(t *testing.T) {
	cmd, _, err := appCmd.Find([]string{"secret", "generate"})
	if err != nil || cmd != appSecretGenerateCmd {
		t.Fatalf("youeye app secret generate: %v", err)
	}
	if cmd.Flags().Lookup("yes") == nil || cmd.Flags().ShorthandLookup("y") == nil {
		t.Fatal("--yes/-y is missing")
	}
}
