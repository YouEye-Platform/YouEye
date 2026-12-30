package cmd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/api"
)

type logBox struct {
	t         *testing.T
	execed    []string
	instances []logInstance
}

func newLogBox(t *testing.T, instances ...logInstance) *logBox {
	b := &logBox{t: t, instances: instances}
	oldRoot, oldData, oldList, oldPSQL, oldAsk, oldJournal := logsIncusLogRoot, appLogsDataRoot, logsListInstances, supportIdentityPSQL, appLogsPSQL, appLogsJournal
	t.Cleanup(func() {
		logsIncusLogRoot, appLogsDataRoot, logsListInstances, supportIdentityPSQL, appLogsPSQL, appLogsJournal = oldRoot, oldData, oldList, oldPSQL, oldAsk, oldJournal
	})
	logsIncusLogRoot, appLogsDataRoot = t.TempDir(), t.TempDir()
	logsListInstances = func() ([]logInstance, error) { return b.instances, nil }
	supportIdentityPSQL = func(context.Context, string) (string, error) { return "[]", nil }
	appLogsPSQL = func(_ context.Context, database, _ string) (string, error) { return "\n", nil }
	appLogsJournal = func(_ context.Context, out *bytes.Buffer, name string, lines int) error {
		b.execed = append(b.execed, name)
		out.WriteString("journal of " + name + " with appsecretvalue\n")
		return nil
	}
	return b
}

func (b *logBox) write(root, path, value string) {
	b.t.Helper()
	path = filepath.Join(root, path)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		b.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(value), 0o600); err != nil {
		b.t.Fatal(err)
	}
}

func (b *logBox) console(name, text string) { b.write(logsIncusLogRoot, name+"/console.log", text) }

func (b *logBox) app(id string, containers ...string) {
	list := `{"appId":"` + id + `","containers":[`
	for i, name := range containers {
		if i > 0 {
			list += ","
		}
		list += `{"name":"main","containerName":"` + name + `"}`
	}
	b.write(appLogsDataRoot, "app-"+id+"/install.json", list+"]}")
	b.write(appLogsDataRoot, "app-"+id+"/secrets/key", "appsecretvalue")
}

func (b *logBox) read(name string, lines int) *api.ContainerLog {
	b.t.Helper()
	log, err := readContainerLogRedacted(context.Background(), name, lines)
	if err != nil {
		b.t.Fatalf("%s: %v", name, err)
	}
	return log
}

func TestContainerLogOfEachKind(t *testing.T) {
	b := newLogBox(t,
		logInstance{Name: "app-photos-ml", OCI: true, AppID: "photos", Running: true},
		logInstance{Name: "app-notes", AppID: "notes", Running: true},
		logInstance{Name: "app-old", Running: true}, // installed before containers carried their app's id
		logInstance{Name: "youeye-postgres", OCI: true, Running: true},
		logInstance{Name: "youeye-odd", Running: true},
		logInstance{Name: "try-1", Running: true},
		logInstance{Name: "app-claims", AppID: "notes", Running: true}, // says it is an app's; no record names it
	)
	b.app("photos", "app-photos-server", "app-photos-ml")
	b.app("notes", "app-notes")
	b.app("old", "app-old")
	b.console("app-photos-ml", "\x1b[32mready\x1b[0m with appsecretvalue\nlogin password=hunter2hunter2\n")
	b.console("youeye-postgres", "token dbpasswordvalue used\nserving\n")
	b.console("try-1", "someone's own words\n")
	b.write(appLogsDataRoot, "postgres/.pg_password", "dbpasswordvalue\n")

	ml := b.read("app-photos-ml", 50)
	if ml.Source != "console" || ml.Reason != "" || strings.Contains(ml.Text, "appsecretvalue") || strings.Contains(ml.Text, "hunter2") ||
		strings.Contains(ml.Text, "\x1b") || !strings.HasPrefix(ml.Text, "ready with ") {
		t.Errorf("%+v", ml)
	}
	for _, name := range []string{"app-notes", "app-old"} {
		if log := b.read(name, 50); log.Source != "journal" || !strings.Contains(log.Text, "journal of "+name) || strings.Contains(log.Text, "appsecretvalue") {
			t.Errorf("%+v", log)
		}
	}
	if pg := b.read("youeye-postgres", 50); pg.Source != "console" || strings.Contains(pg.Text, "dbpasswordvalue") || !strings.Contains(pg.Text, "serving") {
		t.Errorf("%+v", pg)
	}
	// What YouEye's other parts sign in with, whichever container prints it.
	for i, file := range []string{"control/.deploy_secret", "control/.bridge_token", "control/.secret_key", "pihole/.web_password", "backup/.passphrase", "mail/secret"} {
		value := fmt.Sprintf("partvalue%dpartvalue", i)
		b.write(appLogsDataRoot, file, value+"\n")
		b.console("youeye-postgres", "asked with "+value+" today\n")
		if log := b.read("youeye-postgres", 50); strings.Contains(log.Text, value) || !strings.Contains(log.Text, "asked with ") {
			t.Errorf("%s: %+v", file, log)
		}
	}
	if own := b.read("try-1", 50); own.Text != "someone's own words\n" {
		t.Errorf("%+v", own)
	}
	// No console output: a sentence, never a command inside it.
	for _, name := range []string{"youeye-odd", "app-claims"} {
		if log := b.read(name, 50); log.Reason != api.ContainerLogNone || log.Text != "" {
			t.Errorf("%+v", log)
		}
	}
	if got := strings.Join(b.execed, ","); got != "app-notes,app-old" {
		t.Errorf("a command ran inside %s", got)
	}
	if log := b.read("not-there", 50); log != nil {
		t.Errorf("%+v", log)
	}
}

func TestContainerLogOfAStoppedOrSilentContainer(t *testing.T) {
	b := newLogBox(t, logInstance{Name: "app-notes", AppID: "notes"}, logInstance{Name: "app-web", OCI: true, AppID: "web"},
		logInstance{Name: "app-mute", OCI: true, AppID: "mute", Running: true}, logInstance{Name: "app-new", AppID: "new", Running: true})
	b.app("notes", "app-notes")
	b.app("web", "app-web")
	b.app("mute", "app-mute")
	b.app("new", "app-new")
	b.console("app-web", "last words\n")
	b.console("app-mute", "")
	if log := b.read("app-notes", 50); log.Reason != api.ContainerLogStopped || log.Text != "" || len(b.execed) != 0 {
		t.Errorf("%+v %v", log, b.execed)
	}
	if log := b.read("app-web", 50); log.Text != "last words\n" || log.Reason != "" { // what it printed is still there
		t.Errorf("%+v", log)
	}
	if log := b.read("app-mute", 50); log.Reason != api.ContainerLogNone {
		t.Errorf("%+v", log)
	}
	appLogsJournal = func(context.Context, *bytes.Buffer, string, int) error {
		return errors.New("no journal for appsecretvalue")
	}
	if log := b.read("app-new", 50); log.Reason != api.ContainerLogUnreadable || log.Detail == "" || strings.Contains(log.Detail, "appsecretvalue") {
		t.Errorf("%+v", log)
	}
}

// A 50 MB log costs no more memory than its last few megabytes, and gives the lines at its end.
func TestContainerLogOfABigLog(t *testing.T) {
	b := newLogBox(t, logInstance{Name: "app-web", OCI: true, AppID: "web", Running: true}, logInstance{Name: "app-one", OCI: true, AppID: "one", Running: true})
	b.app("web", "app-web")
	b.app("one", "app-one")
	line := strings.Repeat("words and words ", 6) + "\n"
	b.console("app-web", strings.Repeat(line, (50<<20)/len(line))+"the last line\n")
	b.console("app-one", strings.Repeat("0123456789abcde ", 3<<20/8)+"end\n") // one line, longer than all that is read
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	log := b.read("app-web", 500)
	runtime.ReadMemStats(&after)
	if n := strings.Count(log.Text, "\n"); n != 500 || !strings.HasSuffix(log.Text, "the last line\n") {
		t.Errorf("%d lines", n)
	}
	if used := after.TotalAlloc - before.TotalAlloc; used > 40<<20 {
		t.Errorf("%d MB for one read", used>>20)
	}
	if one := b.read("app-one", 500); len(one.Text) > containerLogLine+200 || one.Text == "" {
		t.Errorf("a line of %d bytes", len(one.Text))
	}
}

func TestContainerLogWhenTheSecretsCannotBeRead(t *testing.T) {
	b := newLogBox(t, logInstance{Name: "app-web", OCI: true, AppID: "web", Running: true})
	b.write(appLogsDataRoot, "app-web/install.json", `{"appId":"web","ssoSlug":"youeye-app-web","containers":[{"containerName":"app-web"}]}`)
	b.console("app-web", "client secret oidcvalue\n")
	appLogsPSQL = func(context.Context, string, string) (string, error) { return "", errors.New("down") }
	if log, err := readContainerLogRedacted(context.Background(), "app-web", 5); !errors.Is(err, errClientSecretUnread) || log != nil {
		t.Errorf("%+v %v", log, err)
	}
}

// The tag says whose container it is where the app's install record can't: its stored secrets are looked for too, or
// there is no log when they can't be known, and still no command runs inside.
func TestContainerLogOfAnAppWithADamagedRecord(t *testing.T) {
	for name, record := range map[string]string{"cut in half": `{"appId":"photos","containers":[{"name":"main","contai`, "missing": "", "of another container": `{"appId":"photos","containers":[{"containerName":"app-photos-db"}]}`} {
		b := newLogBox(t, logInstance{Name: "app-photos", AppID: "photos", Running: true})
		b.app("photos", "app-photos")
		b.write(appLogsDataRoot, "app-photos/install.json", record)
		if record == "" {
			_ = os.Remove(filepath.Join(appLogsDataRoot, "app-photos/install.json"))
		}
		b.write(appLogsDataRoot, "config/cli-token", "platformsecretvalue")
		b.console("app-photos", "starting with appsecretvalue\nand platformsecretvalue\n")
		log, err := readContainerLogRedacted(context.Background(), "app-photos", 5)
		if name == "cut in half" {
			if !errors.Is(err, errClientSecretUnread) || log != nil {
				t.Errorf("%s: %+v %v", name, log, err)
			}
		} else if err != nil || strings.Contains(log.Text, "appsecretvalue") || strings.Contains(log.Text, "platformsecretvalue") || !strings.Contains(log.Text, "starting with") {
			t.Errorf("%s: %+v %v", name, log, err)
		}
		if len(b.execed) != 0 {
			t.Errorf("%s: a command ran in %v", name, b.execed)
		}
	}
}

// No tag either (an older install): every app its name could mean is looked at.
func TestContainerLogOfAnUntaggedAppWithADamagedRecord(t *testing.T) {
	b := newLogBox(t, logInstance{Name: "app-photos-server", Running: true})
	b.app("photos", "app-photos-server")
	b.write(appLogsDataRoot, "app-photos/install.json", `{"appId":"photos","containers":[]}`)
	b.console("app-photos-server", "starting with appsecretvalue\n")
	if log := b.read("app-photos-server", 5); strings.Contains(log.Text, "appsecretvalue") || !strings.Contains(log.Text, "starting with") || len(b.execed) != 0 {
		t.Errorf("%+v %v", log, b.execed)
	}
	b.write(appLogsDataRoot, "app-photos/install.json", "{")
	if log, err := readContainerLogRedacted(context.Background(), "app-photos-server", 5); err == nil || log != nil {
		t.Errorf("%+v %v", log, err)
	}
}
