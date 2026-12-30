package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

// readContainerLogRedacted is the Spine API's reader of one container's log (api.ContainerLogReader), with the
// readers and the redaction of the app logs (app_logs_api.go). A command runs only inside an app's own container (its
// journal): YouEye's parts and containers YouEye doesn't know show what they printed, or nothing.
func readContainerLogRedacted(ctx context.Context, name string, lines int) (*api.ContainerLog, error) {
	instances, err := logsListInstances()
	if err != nil {
		return nil, err
	}
	var found *logInstance
	for i := range instances {
		if instances[i].Name == name {
			found = &instances[i]
		}
	}
	if found == nil {
		return nil, nil
	}
	appID := recordedAppOf(*found)
	var stored []string
	if appID != "" {
		if stored, err = appStoredValues(ctx, appID); err != nil {
			return nil, err
		}
	} else {
		stored = platformStoredValues()
		// Its tag or name may still say whose it is (the app's install record is damaged): that app's secrets go too.
		for _, id := range appsNamedBy(*found) {
			if _, err := os.Lstat(filepath.Join(appLogsDataRoot, "app-"+id)); err != nil {
				continue
			}
			values, err := appStoredValues(ctx, id)
			if err != nil {
				return nil, err
			}
			stored = append(stored, values...)
		}
	}
	redactor := supportreport.NewRedactor()
	supportTeach(ctx, redactor)
	redact := func(text string) string { return redactAppLogSecrets(redactor.Text(removeStoredValues(text, stored))) }

	log := &api.ContainerLog{Name: name, Source: "console"}
	var text string
	if appID != "" && !found.OCI {
		log.Source = "journal"
		if !found.Running {
			log.Reason = api.ContainerLogStopped
			return log, nil
		}
		var out bytes.Buffer
		err = appLogsJournal(ctx, &out, name, lines)
		text = out.String()
	} else {
		text, err = tailFile(filepath.Join(logsIncusLogRoot, name, "console.log"), lines)
	}
	switch {
	case errors.Is(err, os.ErrNotExist):
		log.Reason = api.ContainerLogNone
		return log, nil
	case err != nil:
		log.Reason, log.Detail = api.ContainerLogUnreadable, redact(firstLine(err.Error()))
	}
	// Colours go first: a code in the middle of a secret would hide it from the redaction.
	log.Text = shortLines(redact(terminalCode.ReplaceAllString(strings.ReplaceAll(text, "\r\n", "\n"), "")))
	if strings.TrimSpace(log.Text) == "" && log.Reason == "" {
		log.Text, log.Reason = "", api.ContainerLogNone
	}
	return log, nil
}

// appsNamedBy are the apps a container's tag, or without one its name, may mean.
func appsNamedBy(i logInstance) []string {
	var candidates []string
	if i.AppID != "" {
		candidates = append(candidates, i.AppID)
	} else if rest, ok := strings.CutPrefix(i.Name, "app-"); ok {
		for id := rest; id != ""; { // app-<id>, or app-<id>-<part>
			candidates = append(candidates, id)
			cut := strings.LastIndexByte(id, '-')
			id = id[:max(cut, 0)]
		}
	}
	return slices.DeleteFunc(candidates, func(id string) bool { return !storedValueAppID.MatchString(id) })
}

// recordedAppOf is the app whose install record names this container; "" for every other one, whatever its name or
// tag says.
func recordedAppOf(i logInstance) string {
	for _, id := range appsNamedBy(i) {
		data, err := os.ReadFile(filepath.Join(appLogsDataRoot, "app-"+id, "install.json"))
		if err != nil {
			continue
		}
		var record struct {
			Containers []struct {
				ContainerName string `json:"containerName"`
			} `json:"containers"`
		}
		if json.Unmarshal(data, &record) != nil {
			continue
		}
		for _, c := range record.Containers {
			if c.ContainerName == i.Name {
				return id
			}
		}
	}
	return ""
}

// platformSecretFiles hold the values YouEye's own parts sign in to each other with.
var platformSecretFiles = []string{
	"config/cli-token", "config/identity-service-token", "config/drive/*", "config/drive-settings/*", "postgres/.*password",
	"control/.deploy_secret", "control/.bridge_token", "control/.secret_*", "pihole/.web_password", "backup/.passphrase", "mail/secret",
}

// platformStoredValues are the secrets a part of YouEye might print, looked for by value as an app's are. The shapes
// the redactor knows go too, wherever they come from.
func platformStoredValues() []string {
	var values storedValueSet
	for _, pattern := range platformSecretFiles {
		files, _ := filepath.Glob(filepath.Join(appLogsDataRoot, pattern))
		for _, file := range files {
			info, err := os.Lstat(file)
			if err != nil || !info.Mode().IsRegular() || strings.HasSuffix(file, ".json") {
				continue
			}
			if value, ok := readStoredValue(file); ok {
				values.add(value)
			}
		}
	}
	return values.forms()
}

var terminalCode = regexp.MustCompile("\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|[@-Z\\\\-_])")

const (
	// containerLogWindow is how much of a log's end is read, whatever its size.
	containerLogWindow = 4 << 20
	containerLogLine   = 8 << 10
)

// tailFile gives a file's last n whole lines.
func tailFile(path string, n int) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	from := max(0, info.Size()-containerLogWindow)
	data := make([]byte, info.Size()-from)
	read, err := f.ReadAt(data, from)
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	data = data[:read]
	if from > 0 {
		// The first line is cut; half a secret in it would not be recognised.
		if i := bytes.IndexByte(data, '\n'); i >= 0 && i < len(data)-1 {
			data = data[i+1:]
		} else if i := bytes.IndexByte(data, ' '); i >= 0 {
			data = data[i+1:]
		} else {
			return "", nil
		}
	}
	end := len(data)
	if end > 0 && data[end-1] == '\n' {
		end--
	}
	for i := end - 1; i >= 0; i-- {
		if data[i] == '\n' {
			if n--; n == 0 {
				return string(data[i+1:]), nil
			}
		}
	}
	return string(data), nil
}

// shortLines cuts lines nobody reads to their end.
func shortLines(text string) string {
	if len(text) <= containerLogLine {
		return text
	}
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		if len(line) > containerLogLine {
			lines[i] = strings.ToValidUTF8(line[:containerLogLine], "") + " …"
		}
	}
	return strings.Join(lines, "\n")
}
