package cmd

import (
	"bytes"
	"context"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

// readAppLogsRedacted is the Spine API's app log reader (api.AppLogsReader): each container of the app (main and its
// sidecars), its newest lines as `youeye logs` reads them, without the app's stored secrets and input values
// (appStoredValues), every part redacted by one redactor taught this box's names, then of the secrets apps print in
// words (redactAppLogSecrets).
func readAppLogsRedacted(ctx context.Context, appID string, lines int) ([]api.AppLogPart, error) {
	instances, err := logsListInstances()
	if err != nil {
		return nil, err
	}
	containers := appLogContainers(appID, instances)
	if len(containers) == 0 {
		return nil, nil
	}
	// The app's own secrets and the owner's values for it go by value first, whatever shape the app prints them in
	// (read before the redactor is taught, so those questions have the time left).
	stored, err := appStoredValues(ctx, appID)
	if err != nil {
		return nil, err
	}
	redactor := supportreport.NewRedactor()
	supportTeach(ctx, redactor)
	redact := func(text string) string { return redactAppLogSecrets(redactor.Text(removeStoredValues(text, stored))) }
	parts := make([]api.AppLogPart, 0, len(containers))
	for _, c := range containers {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		part := api.AppLogPart{Container: c.Name, Role: logRole(appID, c)}
		var out bytes.Buffer
		if c.OCI {
			err = tailConsoleLog(&out, filepath.Join(logsIncusLogRoot, c.Name, "console.log"), lines)
		} else {
			err = appLogsJournal(ctx, &out, c.Name, lines)
		}
		if err != nil {
			part.Error = redact(firstLine(err.Error()))
		}
		part.Text = redact(out.String())
		parts = append(parts, part)
	}
	return parts, nil
}

// appLogsJournal reads a native app's journal (a system container), its output captured.
var appLogsJournal = func(ctx context.Context, out *bytes.Buffer, name string, lines int) error {
	var stderr bytes.Buffer
	c := exec.CommandContext(ctx, "incus", "exec", name, "--", "journalctl", "-n", strconv.Itoa(lines), "--no-pager")
	c.Stdout, c.Stderr = out, &stderr
	if err := c.Run(); err != nil {
		if text := strings.TrimSpace(stderr.String()); text != "" {
			return &appLogsError{text}
		}
		return err
	}
	return nil
}

type appLogsError struct{ text string }

func (e *appLogsError) Error() string { return e.text }
