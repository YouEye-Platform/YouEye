package drive

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBoxShareName(t *testing.T) {
	for name, want := range map[string]string{
		"Smith home":          "Smith-home",
		"  L'été à Orléans! ": "Lété-à-Orléans",
		"Дом Ивановых":        "Дом-Ивановых",
		"smith_home-2":        "smith_home-2",
		"a / b \\ c":          "a-b-c",
		"---":                 "Drive",
		"":                    "Drive",
		"🏠":                   "Drive",
		"Home":                "Drive",
		"APPS":                "Drive",
		"Global":              "Drive",
		"IPC$":                "Drive",
		"Pipe":                "Drive",
		"mailslot":            "Drive",
		"print":               "Drive",
	} {
		if got := boxShareName(name); got != want {
			t.Errorf("%q: %q, want %q", name, got, want)
		}
	}
	long := boxShareName(strings.Repeat("Ж", 300))
	if n := len([]rune(long)); n == 0 || n > shareNameMax {
		t.Errorf("a long name has %d characters", n)
	}
	if boxShareName(long) != long {
		t.Error("a share's name is not its own share name")
	}
}

func TestBoxShareAfterARename(t *testing.T) {
	file := filepath.Join(t.TempDir(), "share.json")
	c := testConfig()
	step := func(site, name, previous string) {
		t.Helper()
		if site == "-" {
			c.Web = nil
		} else {
			c.Web = &WebConfig{SiteName: site}
		}
		for range 2 { // (the second time from the file)
			got, err := boxShares(file, c)
			if err != nil || got.Name != name || got.Previous != previous {
				t.Fatalf("%q: %+v %v, want %q after %q", site, got, err, name, previous)
			}
		}
	}
	step("Smith home", "Smith-home", "")
	step("Дом", "Дом", "Smith-home")
	step("-", "Дом", "Smith-home") // the box's name not said
	step("ДОМ", "ДОМ", "Smith-home")
	step("Smith home", "Smith-home", "ДОМ")
	step("home", "Drive", "Smith-home")
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("%v %v", info, err)
	}
	// A file someone else wrote never puts a section of theirs into smb.conf.
	if err := os.WriteFile(file, []byte(`{"schema":"youeye.drive.share.v1","name":"x]\npath = /","previous":""}`), 0o600); err != nil {
		t.Fatal(err)
	}
	step("Smith home", "Smith-home", "")
}
