package cmd

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func withLogFakes(t *testing.T, instances []logInstance) (*[]string, string) {
	t.Helper()
	oldList, oldExec, oldRoot := logsListInstances, logsExec, logsIncusLogRoot
	t.Cleanup(func() { logsListInstances, logsExec, logsIncusLogRoot = oldList, oldExec, oldRoot })
	logsListInstances = func() ([]logInstance, error) { return instances, nil }
	var calls []string
	logsExec = func(w io.Writer, name string, args ...string) error {
		calls = append(calls, name+" "+strings.Join(args, " "))
		fmt.Fprintln(w, "journal of", args)
		return nil
	}
	logsIncusLogRoot = t.TempDir()
	return &calls, logsIncusLogRoot
}

func TestLogsOfAnOCIAppReadItsConsoleLogFile(t *testing.T) {
	calls, root := withLogFakes(t, []logInstance{{Name: "app-sonarr", OCI: true}, {Name: "youeye-control"}})
	os.MkdirAll(filepath.Join(root, "app-sonarr"), 0o755)
	var lines []string
	for i := 1; i <= 150; i++ {
		lines = append(lines, fmt.Sprintf("line %d", i))
	}
	os.WriteFile(filepath.Join(root, "app-sonarr", "console.log"), []byte(strings.Join(lines, "\n")+"\n"), 0o600)
	var out bytes.Buffer
	if err := runLogs(&out, "sonarr", 3); err != nil {
		t.Fatal(err)
	}
	if out.String() != "line 148\nline 149\nline 150\n" || len(*calls) != 0 {
		t.Fatalf("out %q calls %q", out.String(), *calls)
	}
}

func TestLogsOfANativeAppShowItsJournalAndEveryContainer(t *testing.T) {
	calls, _ := withLogFakes(t, []logInstance{{Name: "app-immich"}, {Name: "app-immich-ml"}, {Name: "app-immichx"}})
	var out bytes.Buffer
	if err := runContainerLogs(&out, "immich", 50); err != nil {
		t.Fatal(err)
	}
	want := []string{"incus exec app-immich -- journalctl -n 50 --no-pager", "incus exec app-immich-ml -- journalctl -n 50 --no-pager"}
	if strings.Join(*calls, "|") != strings.Join(want, "|") || !strings.Contains(out.String(), "== app-immich-ml ==") {
		t.Fatalf("calls %q out %q", *calls, out.String())
	}
}

func TestLogsNameTheMissingContainerAndTheExactNameWins(t *testing.T) {
	calls, _ := withLogFakes(t, []logInstance{{Name: "youeye-pihole", OCI: true}, {Name: "app-youeye-pihole"}})
	if err := runContainerLogs(io.Discard, "nothing", 10); err == nil || !strings.Contains(err.Error(), `no container "nothing", app-nothing or app-nothing-*`) {
		t.Fatalf("err %v", err)
	}
	if err := runContainerLogs(io.Discard, "youeye-pihole", 10); err == nil || !strings.Contains(err.Error(), "no console output yet") || len(*calls) != 0 {
		t.Fatalf("err %v calls %q", err, *calls)
	}
}

func TestLogsOfAnAppWithSidecarsShowMainOrTheNamedSidecar(t *testing.T) {
	_, root := withLogFakes(t, []logInstance{
		{Name: "app-ghostfolio-main", OCI: true}, {Name: "app-ghostfolio-valkey", OCI: true},
		{Name: "app-ghostfolio-ghostfolio", OCI: true, AppID: "ghostfolio"},
		// Another app whose name starts the same: tagged with its own id, never one of ghostfolio's.
		{Name: "app-ghostfolio-x", OCI: true, AppID: "ghostfolio-x"},
	})
	for _, name := range []string{"app-ghostfolio-main", "app-ghostfolio-valkey", "app-ghostfolio-ghostfolio", "app-ghostfolio-x"} {
		os.MkdirAll(filepath.Join(root, name), 0o755)
		os.WriteFile(filepath.Join(root, name, "console.log"), []byte("log of "+name+"\n"), 0o600)
	}
	var out, notes bytes.Buffer
	instances, _ := logsListInstances()
	targets, err := appLogTargets("ghostfolio", "", false, instances, &notes)
	if err != nil || len(targets) != 1 || targets[0].Name != "app-ghostfolio-main" {
		t.Fatalf("main: %v %v", targets, err)
	}
	if notes.String() != "ghostfolio also runs ghostfolio, valkey: youeye logs ghostfolio --sidecar <name>, or --all\n" {
		t.Fatalf("notes %q", notes.String())
	}
	if err := runLogsOf(&out, "ghostfolio", "valkey", false, 10); err != nil || out.String() != "log of app-ghostfolio-valkey\n" {
		t.Fatalf("sidecar: %q %v", out.String(), err)
	}
	out.Reset()
	if err := runLogsOf(&out, "ghostfolio", "", true, 10); err != nil || strings.Count(out.String(), "== app-ghostfolio-") != 3 || strings.Contains(out.String(), "app-ghostfolio-x") {
		t.Fatalf("all: %q %v", out.String(), err)
	}
	err = runLogsOf(io.Discard, "ghostfolio", "redis", false, 10)
	if err == nil || err.Error() != `ghostfolio has no container "redis"; its containers: ghostfolio, main, valkey` {
		t.Fatalf("unknown sidecar: %v", err)
	}
	if err := runLogsOf(io.Discard, "nothing", "valkey", false, 10); err == nil || err.Error() != `no app "nothing"` {
		t.Fatalf("unknown app: %v", err)
	}
	// A one-container app: its container, no note; `--sidecar main` names it too.
	out.Reset()
	if err := runLogsOf(&out, "ghostfolio-x", "", false, 10); err != nil || out.String() != "log of app-ghostfolio-x\n" {
		t.Fatalf("single: %q %v", out.String(), err)
	}
}

// The core containers are OCI containers: `youeye logs control|id|ui` read their console logs, never a journal.
func TestLogsOfTheCoreContainersReadTheirConsoleLogs(t *testing.T) {
	calls, root := withLogFakes(t, nil)
	for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui"} {
		os.MkdirAll(filepath.Join(root, name), 0o755)
		os.WriteFile(filepath.Join(root, name, "console.log"), []byte("first\n"+name+" ready\n"), 0o600)
	}
	for component, name := range map[string]string{"control": "youeye-control", "id": "youeye-id", "ui": "youeye-ui"} {
		var out bytes.Buffer
		if err := runLogs(&out, component, 1); err != nil {
			t.Fatal(err)
		}
		if out.String() != name+" ready\n" || len(*calls) != 0 {
			t.Fatalf("%s: out %q calls %q", component, out.String(), *calls)
		}
	}
}
