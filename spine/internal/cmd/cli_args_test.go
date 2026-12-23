package cmd

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

func TestValidateAppInstallArgs(t *testing.T) {
	ok := []struct {
		args                []string
		url                 string
		trusted, allowSetup bool
		source              string
	}{
		{[]string{"notes"}, "", false, false, ""},
		{[]string{"notes"}, "", false, false, "example-source"},
		{[]string{"notes"}, "", true, false, "file:notes"},
		{nil, "https://example.com/youeye-app.yaml", true, false, ""},
		{nil, "https://example.com/youeye-app.yaml", true, true, ""},
	}
	for _, c := range ok {
		if err := validateAppInstallArgs(c.args, c.url, c.trusted, c.allowSetup, c.source); err != nil {
			t.Errorf("%+v refused: %v", c, err)
		}
	}
	bad := []struct {
		args                []string
		url                 string
		trusted, allowSetup bool
		source              string
	}{
		{nil, "", false, false, ""},
		{[]string{"notes"}, "", false, true, ""},
		{[]string{"notes"}, "", true, false, ""},
		{[]string{"notes"}, "", true, false, "file:another"},
		{[]string{"notes"}, "https://example.com/youeye-app.yaml", true, false, ""},
		{nil, "https://example.com/youeye-app.yaml", true, false, "example-source"},
	}
	for _, c := range bad {
		if err := validateAppInstallArgs(c.args, c.url, c.trusted, c.allowSetup, c.source); err == nil {
			t.Errorf("%+v accepted", c)
		}
	}
}

// --home-network is for a URL install only, and the request says so only when it is given.
func TestURLInstallRequestHomeNetwork(t *testing.T) {
	if body := urlInstallRequest("https://example.com/youeye-app.yaml", false, false); body["homeNetworkAddress"] != nil {
		t.Errorf("no --home-network must send no flag: %v", body)
	}
	if body := urlInstallRequest("https://192.168.1.20/youeye-app.yaml", true, true); body["homeNetworkAddress"] != true || body["allowSetup"] != true {
		t.Errorf("--home-network --allow-setup: %v", body)
	}
	// The command passes --allow-setup || --home-network as the URL-only flags: with an app name they are refused.
	if err := validateAppInstallArgs([]string{"notes"}, "", false, true, ""); err == nil || !strings.Contains(err.Error(), "--home-network") {
		t.Errorf("--home-network without --url: %v", err)
	}
}

// Without --source the Control Panel picks the official Market; --source names one.
func TestInstallRequestSource(t *testing.T) {
	cmd := &cobra.Command{}
	cmd.Flags().Bool("public-access", false, "")
	if body := installRequest(cmd, "notes", ""); body["sourceId"] != nil || body["appId"] != "notes" {
		t.Fatalf("no --source must leave the source to the Control Panel: %v", body)
	}
	if body := installRequest(cmd, "notes", "example-source"); body["sourceId"] != "example-source" {
		t.Fatalf("--source must be sent: %v", body)
	}
}

func TestAppUpdateArgsAndPayload(t *testing.T) {
	if err := validateAppUpdateArgs(nil, true, true, 0); err == nil {
		t.Error("--all --allow-setup accepted")
	}
	if err := validateAppUpdateArgs(nil, true, false, 1); err == nil {
		t.Error("--all --set accepted")
	}
	if err := validateAppUpdateArgs(nil, false, false, 0); err == nil {
		t.Error("no app and no --all accepted")
	}
	if err := validateAppUpdateArgs([]string{"notes"}, false, true, 1); err != nil {
		t.Errorf("update notes --allow-setup --set refused: %v", err)
	}
	if appUpdatePayload(false, false, false, nil) != nil {
		t.Error("a plain update sends no body")
	}
	payload, _ := appUpdatePayload(false, true, false, nil).(map[string]interface{})
	if payload["allowSetup"] != true || payload["confirm_switch"] != nil || payload["inputs"] != nil {
		t.Errorf("--allow-setup payload: %v", payload)
	}
	payload, _ = appUpdatePayload(true, true, false, nil).(map[string]interface{})
	if payload["allowSetup"] != true || payload["confirm_switch"] != true {
		t.Errorf("-y --allow-setup payload: %v", payload)
	}
	payload, _ = appUpdatePayload(false, false, false, map[string]interface{}{"api_key": "k"}).(map[string]interface{})
	if inputs, _ := payload["inputs"].(map[string]interface{}); inputs["api_key"] != "k" || payload["allowSetup"] != nil {
		t.Errorf("--set payload: %v", payload)
	}
	payload, _ = appUpdatePayload(false, false, true, nil).(map[string]interface{})
	if payload["allowFolders"] != true || payload["allowSetup"] != nil {
		t.Errorf("--allow-folders payload: %v", payload)
	}
	appUpdateAllowFolders = true
	defer func() { appUpdateAllowFolders = false }()
	if err := validateAppUpdateArgs(nil, true, false, 0); err == nil {
		t.Error("--all --allow-folders accepted")
	}
}

func TestParseInputSets(t *testing.T) {
	old := inputReader
	t.Cleanup(func() { inputReader = old })
	inputReader = strings.NewReader("from-stdin\nsecond line\n")
	values, err := parseInputSets([]string{"client_id=a=b=c", "client_secret=-", "region= eu "}, false)
	if err != nil {
		t.Fatal(err)
	}
	if values["client_id"] != "a=b=c" || values["client_secret"] != "from-stdin" || values["region"] != "eu" {
		t.Errorf("values: %v", values)
	}
	if values, err := parseInputSets([]string{"note="}, true); err != nil || values["note"] != nil {
		t.Errorf("name= with allowEmpty: %v %v", values, err)
	} else if _, present := values["note"]; !present {
		t.Error("name= must clear (null), not be left out")
	}
	inputReader = strings.NewReader("x\ny\n")
	for _, bad := range [][]string{
		{"Bad-Name=x"}, {"novalue"}, {"=x"}, {"a=1", "a=2"}, {"a="}, {"a=-", "b=-"},
		{"a=" + strings.Repeat("x", 4097)}, {"a=x\ty"}, {`a=x\y`}, {`a="x"`}, {"a='x"},
	} {
		if _, err := parseInputSets(bad, false); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// An unreachable Control Panel (or a missing CLI token) must fail the command, not exit 0.
func TestRequireCPFailsWithExitCode(t *testing.T) {
	if _, err := os.Stat(controlapi.CLITokenPath); err == nil {
		t.Skip("a real CLI token exists on this machine")
	}
	old, oldComing := controlClient, cpComing
	controlClient, cpComing = nil, func() bool { return false }
	t.Cleanup(func() { controlClient, cpComing = old, oldComing })
	err := requireCP()
	var exit *ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 || exit.Error() != "" {
		t.Fatalf("requireCP without a token: %#v", err)
	}
}

func TestInstallAccessFieldsOnlyWhenFlagGiven(t *testing.T) {
	cmd := &cobra.Command{}
	var public bool
	cmd.Flags().BoolVar(&public, "public-access", false, "")
	appInstallPublic = false
	if body := installAccessFields(cmd, map[string]interface{}{"appId": "razzia"}); body["publicAccess"] != nil {
		t.Fatalf("no flag must leave the manifest default: %v", body)
	}
	if err := cmd.Flags().Set("public-access", "false"); err != nil {
		t.Fatal(err)
	}
	appInstallPublic = public
	if body := installAccessFields(cmd, map[string]interface{}{"appId": "razzia"}); body["publicAccess"] != false {
		t.Fatalf("--public-access=false must be sent: %v", body)
	}
	if err := cmd.Flags().Set("public-access", "true"); err != nil {
		t.Fatal(err)
	}
	appInstallPublic = public
	if body := installAccessFields(cmd, map[string]interface{}{"appId": "razzia"}); body["publicAccess"] != true {
		t.Fatalf("--public-access must be sent: %v", body)
	}
}

func TestAppCredentialsPathAndEntries(t *testing.T) {
	if got := appCredentialsPath("razzia"); got != "/api/market/credentials?app=razzia" {
		t.Fatalf("path = %q", got)
	}
	if got := appCredentialsPath("a b&c"); got != "/api/market/credentials?app=a+b%26c" {
		t.Fatalf("escaped path = %q", got)
	}
	entries := appCredentialEntries(map[string]interface{}{"credentials": []interface{}{
		map[string]interface{}{"label": "Admin", "username": "admin", "password": "fixture"},
		"not an object",
		map[string]interface{}{"label": "Late", "username": "admin@localhost", "password": "", "notSetUp": true},
	}})
	if len(entries) != 2 || entries[0] != (appCredentialEntry{Label: "Admin", Username: "admin", Password: "fixture"}) ||
		entries[1] != (appCredentialEntry{Label: "Late", Username: "admin@localhost", NotSetUp: true}) {
		t.Fatalf("entries = %+v", entries)
	}
	if len(appCredentialEntries(map[string]interface{}{"credentials": []interface{}{}})) != 0 {
		t.Fatal("an empty list must give no entries")
	}
}

func TestInputRefusal(t *testing.T) {
	body := `{"error":"Demo needs these values before it can be installed: Client ID (client_id), API key (api_key).","code":"input-required",` +
		`"inputs":[{"name":"client_id","label":"Client ID","help":"Use https://demo.box.example.test/callback.","link":"https://example.com/dev","secret":false},` +
		`{"name":"api_key","label":"API key","secret":true}]}`
	err := inputRefusal(&controlapi.HTTPError{StatusCode: 400, Body: []byte(body)})
	if err == nil {
		t.Fatal("an input-required answer is shown")
	}
	want := "Demo needs these values before it can be installed: Client ID (client_id), API key (api_key).\n" +
		"  client_id: Client ID. Use https://demo.box.example.test/callback. Where to get it: https://example.com/dev\n" +
		"  api_key: API key (secret: --set api_key=- types it without echo)"
	if err.Error() != want {
		t.Fatalf("got %q", err.Error())
	}
	if inputRefusal(&controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"busy","code":"app-busy"}`)}) != nil {
		t.Fatal("other answers are left to the caller")
	}
	if inputRefusal(errors.New("plain")) != nil || inputRefusal(nil) != nil {
		t.Fatal("not an HTTP answer")
	}
}
