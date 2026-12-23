package cmd

import (
	"strings"
	"testing"
)

func TestParseSignInSets(t *testing.T) {
	old := inputReader
	t.Cleanup(func() { inputReader = old })
	inputReader = strings.NewReader("Correct-Horse=9\nsecond line\n")
	values, err := parseSignInSets([]string{"signin.username= maria ", "signin.password=-", "owner.username=a=b"}, "")
	if err != nil {
		t.Fatal(err)
	}
	signin, _ := values["signin"].(map[string]interface{})
	owner, _ := values["owner"].(map[string]interface{})
	if signin["username"] != "maria" || signin["password"] != "Correct-Horse=9" || owner["username"] != "a=b" || len(values) != 2 {
		t.Errorf("values: %v", values)
	}
	if values, err := parseSignInSets(nil, ""); err != nil || len(values) != 0 {
		t.Errorf("no --sign-in: %v %v", values, err)
	}
	// A password on the command line is refused, and nothing is read from standard input for it.
	inputReader = strings.NewReader("must-not-be-read\n")
	for _, bad := range [][]string{
		{"signin.password=hunter22"}, {"signin.password="}, {"signin.username="}, {"signin"}, {"signin=x"},
		{"signin.email=x"}, {"Sign-In.username=x"}, {".username=x"}, {"signin.username=a", "signin.username=b"},
	} {
		if _, err := parseSignInSets(bad, ""); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	// A mistyped key never echoes what follows "=" (it may be a password).
	if _, err := parseSignInSets([]string{"signin.pasword=Secret-Value1"}, ""); err == nil || strings.Contains(err.Error(), "Secret-Value1") {
		t.Errorf("mistyped key: %v", err)
	}
	if rest, _ := inputReader.(*strings.Reader); rest.Len() != len("must-not-be-read\n") {
		t.Error("a refused --sign-in read standard input")
	}
	// Standard input is read once: by a --set name=- or one --sign-in.
	inputReader = strings.NewReader("a\nb\n")
	if _, err := parseSignInSets([]string{"signin.password=-"}, stdinSet([]string{"region=eu", "api_key=-"})); err == nil ||
		!strings.Contains(err.Error(), "only one value") {
		t.Errorf("--set api_key=- and --sign-in signin.password=-: %v", err)
	}
	if _, err := parseSignInSets([]string{"signin.password=-", "owner.password=-"}, ""); err == nil {
		t.Error("two passwords from standard input accepted")
	}
	if stdinSet([]string{"a=1", "b=x-"}) != "" {
		t.Error("only a value of exactly - reads standard input")
	}
}

func TestSignInChangeBody(t *testing.T) {
	old := inputReader
	t.Cleanup(func() { inputReader = old })
	inputReader = strings.NewReader("battery-staple\n")
	body, err := signInChangeBody("signin", true, " maria ", true, "-")
	if err != nil {
		t.Fatal(err)
	}
	if body["id"] != "signin" || body["username"] != "maria" || body["password"] != "battery-staple" || len(body) != 3 {
		t.Errorf("body: %v", body)
	}
	if body, err := signInChangeBody("signin", true, "maria", false, ""); err != nil || body["password"] != nil {
		t.Errorf("--username alone: %v %v", body, err)
	}
	inputReader = strings.NewReader("must-not-be-read\n")
	for name, call := range map[string]func() (map[string]interface{}, error){
		"nothing given":           func() (map[string]interface{}, error) { return signInChangeBody("signin", false, "", false, "") },
		"a password value":        func() (map[string]interface{}, error) { return signInChangeBody("signin", false, "", true, "hunter22") },
		"an empty password value": func() (map[string]interface{}, error) { return signInChangeBody("signin", false, "", true, "") },
		"an empty user name":      func() (map[string]interface{}, error) { return signInChangeBody("signin", true, "  ", false, "") },
		"a bad id":                func() (map[string]interface{}, error) { return signInChangeBody("Sign-In", true, "maria", false, "") },
		"a password and a bad id": func() (map[string]interface{}, error) { return signInChangeBody("../x", false, "", true, "-") },
	} {
		if _, err := call(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if rest, _ := inputReader.(*strings.Reader); rest.Len() != len("must-not-be-read\n") {
		t.Error("a refused change read standard input")
	}
	inputReader = strings.NewReader("\n")
	if _, err := signInChangeBody("signin", false, "", true, "-"); err == nil {
		t.Error("an empty password from standard input accepted")
	}
	// The flags: --password takes a value ("-"), --username a name; both are on the command.
	if appSignInCmd.Flags().Lookup("password") == nil || appSignInCmd.Flags().Lookup("username") == nil ||
		appInstallCmd.Flags().Lookup("sign-in") == nil {
		t.Fatal("sign-in flags missing")
	}
	if err := appSignInCmd.Args(appSignInCmd, []string{"hermes"}); err == nil {
		t.Error("youeye app sign-in needs the app and the id")
	}
}

func TestSignInLines(t *testing.T) {
	app := decodeFixture(t, `{"id":"hermes","signIn":[
		{"id":"signin","label":"Dashboard","username":"admin","choose":{"username":"name","password":true,"change":"restart","minLength":8}},
		{"id":"owner","label":"Owner","username":"owner","choose":{"password":true,"change":"none","minLength":8}},
		{"id":"Bad Id","label":"X","username":"x","choose":{"password":true}}]}`)
	lines := marketSignInLines(app)
	if len(lines) != 2 ||
		lines[0] != [2]string{"Sign-in: Dashboard", "--sign-in signin.username=<name> (default admin), --sign-in signin.password=- (default: a generated one)"} ||
		lines[1] != [2]string{"Sign-in: Owner", "--sign-in owner.password=- (default: a generated one)"} {
		t.Errorf("lines: %q", lines)
	}
	entries := appCredentialEntries(map[string]interface{}{"credentials": []interface{}{
		map[string]interface{}{"label": "Dashboard", "username": "maria", "password": "p", "id": "signin", "canChange": true,
			"choose": map[string]interface{}{"username": "name", "password": true, "change": "restart"}},
		map[string]interface{}{"label": "Owner", "username": "owner", "password": "p", "id": "owner", "canChange": false,
			"choose": map[string]interface{}{"password": true, "change": "none"}},
		map[string]interface{}{"label": "Admin", "username": "admin", "password": "p"},
		map[string]interface{}{"label": "WebUI", "username": "admin", "password": "p", "id": "webui", "canChange": true,
			"choose": map[string]interface{}{"password": true, "change": "restart"}},
	}})
	if len(entries) != 4 || entries[0].Username != "maria" {
		t.Fatalf("entries: %+v", entries)
	}
	if got := credentialChangeLine("hermes", entries[0]); got != "  change it: youeye app sign-in hermes signin [--username <name>] [--password -]" {
		t.Errorf("restart entry: %q", got)
	}
	if got := credentialChangeLine("hermes", entries[1]); !strings.Contains(got, "app's own settings") {
		t.Errorf("install-only entry: %q", got)
	}
	if got := credentialChangeLine("hermes", entries[2]); got != "" {
		t.Errorf("an entry the owner did not choose: %q", got)
	}
	// Only what may be chosen is offered: a password-only entry has no --username.
	if got := credentialChangeLine("qbittorrent", entries[3]); got != "  change it: youeye app sign-in qbittorrent webui [--password -]" {
		t.Errorf("password-only entry: %q", got)
	}
}
