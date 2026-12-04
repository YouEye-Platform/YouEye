package backup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The Shared folders choice round-trips through youeye.yaml as written (true or false), an absent one stays absent
// (not decided, never read as a written false), and the rest of the file is kept.
func TestSharedFoldersChoiceRoundTrips(t *testing.T) {
	previous := youeyeConfigFile
	youeyeConfigFile = filepath.Join(t.TempDir(), "youeye.yaml")
	t.Cleanup(func() { youeyeConfigFile = previous })
	if err := os.WriteFile(youeyeConfigFile, []byte("domain: box.example\nbackup:\n  enabled: true\n  media_id: drive-1\n"), 0644); err != nil {
		t.Fatal(err)
	}

	cfg, err := ReadBackupConfig()
	if err != nil || cfg == nil || cfg.SharedFolders != nil {
		t.Fatalf("an old config read %#v, %v; want the choice absent", cfg, err)
	}
	if encoded, _ := json.Marshal(cfg); strings.Contains(string(encoded), "sharedFolders") {
		t.Fatalf("an absent choice is sent as %s", encoded)
	}
	if err := SaveBackupConfig(cfg); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(youeyeConfigFile)
	if strings.Contains(string(raw), "shared_folders") || !strings.Contains(string(raw), "domain: box.example") {
		t.Fatalf("saving an undecided config wrote:\n%s", raw)
	}

	for _, value := range []bool{true, false} {
		var posted ScheduleConfig
		body := `{"enabled":true,"targetPath":"","mediaId":"drive-1","sharedFolders":` + map[bool]string{true: "true", false: "false"}[value] + `,"schedule":{}}`
		if err := json.Unmarshal([]byte(body), &posted); err != nil {
			t.Fatal(err)
		}
		if err := SaveBackupConfig(&posted); err != nil {
			t.Fatal(err)
		}
		read, err := ReadBackupConfig()
		if err != nil || read.SharedFolders == nil || *read.SharedFolders != value {
			t.Fatalf("wrote %v, read %#v, %v", value, read, err)
		}
		if encoded, _ := json.Marshal(read); !strings.Contains(string(encoded), `"sharedFolders":`+map[bool]string{true: "true", false: "false"}[value]) {
			t.Fatalf("a written %v is sent as %s", value, encoded)
		}
	}
}
