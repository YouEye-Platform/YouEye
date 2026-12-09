package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
)

// youeye updates: the box's automatic updates. The settings live in youeye.yaml (`updates:` and `timezone`) and are
// changed through the Spine API (PATCH /api/config), as Settings → Updates changes them, so a change never races
// the API's own saves.
var updatesCmd = &cobra.Command{
	Use:   "updates",
	Short: "Show or change automatic updates (System and apps), their window and the box's time zone",
	Long: `Shows whether the box installs System and app updates by itself, the nightly window it uses (box time),
the box's time zone and what the last nights did.

  youeye updates auto system on|off     install System updates automatically, or not
  youeye updates auto apps on|off       install app updates automatically, or not
  youeye updates window 03:00-05:00     the nightly window, in box time (it may cross midnight)
  youeye updates timezone Europe/Berlin the box's time zone (an IANA name), for the window and the apps`,
	Args: cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		config, err := updatesConfigClient.get()
		if err != nil {
			return err
		}
		printUpdates(cmd.OutOrStdout(), config, readSystemAutoRecord(systemAutoRecordPath))
		return nil
	},
}

var updatesAutoCmd = &cobra.Command{
	Use:   "auto system|apps on|off",
	Short: "Turn automatic System or app updates on or off",
	Args:  cobra.ExactArgs(2),
	RunE: func(cmd *cobra.Command, args []string) error {
		if args[0] != "system" && args[0] != "apps" {
			return fmt.Errorf("say which: system or apps")
		}
		var on bool
		switch args[1] {
		case "on":
			on = true
		case "off":
		default:
			return fmt.Errorf("say on or off")
		}
		block, err := currentUpdatesBlock()
		if err != nil {
			return err
		}
		if args[0] == "system" {
			block.System = &on
		} else {
			block.Apps = &on
		}
		if err := updatesConfigClient.patch(map[string]interface{}{"updates": block}); err != nil {
			return err
		}
		what := map[string]string{"system": "System", "apps": "App"}[args[0]]
		fmt.Fprintf(cmd.OutOrStdout(), "%s updates are installed automatically: %s.\n", what, args[1])
		return nil
	},
}

var updatesWindowCmd = &cobra.Command{
	Use:   "window HH:MM-HH:MM",
	Short: "Set the nightly window for automatic updates (box time)",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		window, err := autoupdate.ParseWindowRange(args[0])
		if err != nil {
			return err
		}
		block, err := currentUpdatesBlock()
		if err != nil {
			return err
		}
		block.Window = &autoupdate.BlockWindow{Start: window.StartClock(), End: window.EndClock()}
		if err := updatesConfigClient.patch(map[string]interface{}{"updates": block}); err != nil {
			return err
		}
		fmt.Fprintf(cmd.OutOrStdout(), "Automatic updates run between %s and %s box time.\n", window.StartClock(), window.EndClock())
		return nil
	},
}

var updatesTimezoneCmd = &cobra.Command{
	Use:   "timezone <zone>",
	Short: "Set the box's time zone (an IANA name such as Europe/Berlin)",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		location, err := autoupdate.Location(args[0])
		if err != nil {
			return err
		}
		if err := updatesConfigClient.patch(map[string]interface{}{"timezone": location.String()}); err != nil {
			return err
		}
		// The Control Panel sees the change within a minute and moves the apps to it (each restarted once).
		fmt.Fprintf(cmd.OutOrStdout(), "The box's time zone is %s. Apps take it within a few minutes, each restarted once.\n", location.String())
		return nil
	},
}

func init() {
	updatesCmd.AddCommand(updatesAutoCmd, updatesWindowCmd, updatesTimezoneCmd)
}

// currentUpdatesBlock is the stored block (keys absent stay absent: the defaults keep applying to them).
func currentUpdatesBlock() (autoupdate.Block, error) {
	var block autoupdate.Block
	config, err := updatesConfigClient.get()
	if err != nil {
		return block, err
	}
	if raw, ok := config["updates"]; ok && raw != nil {
		encoded, _ := json.Marshal(raw)
		if err := json.Unmarshal(encoded, &block); err != nil {
			return block, fmt.Errorf("the stored updates block can't be read: %w", err)
		}
	}
	return block, nil
}

func printUpdates(out io.Writer, config map[string]interface{}, record *systemAutoRecord) {
	encoded, _ := json.Marshal(map[string]interface{}{"timezone": config["timezone"], "extra": config["extra"], "updates": config["updates"]})
	var asYAML map[string]interface{}
	_ = json.Unmarshal(encoded, &asYAML)
	settings, warnings := autoupdate.Parse(mustYAML(asYAML))
	onOff := map[bool]string{true: "on", false: "off"}
	zone := settings.Zone
	if zone == "" {
		zone = "UTC (none set)"
	} else if _, err := autoupdate.Location(zone); err != nil {
		zone += " (unknown: the window is in UTC)"
	}
	fmt.Fprintf(out, "System updates:  %s\n", onOff[settings.System])
	fmt.Fprintf(out, "App updates:     %s\n", onOff[settings.Apps])
	fmt.Fprintf(out, "Window:          %s box time\n", settings.Window)
	fmt.Fprintf(out, "Time zone:       %s\n", zone)
	for _, warning := range warnings {
		fmt.Fprintf(out, "Warning:         %s\n", warning)
	}
	if record == nil {
		return
	}
	if record.Current != nil {
		fmt.Fprintf(out, "Installing:      %s → %s (%s, started %s)\n", releasecache.DisplayVersion(record.Current.FromVersion), releasecache.DisplayVersion(record.Current.TargetVersion), record.Current.Phase, record.Current.StartedAt)
	}
	if n := len(record.Attempts); n > 0 {
		last := record.Attempts[n-1]
		line := fmt.Sprintf("%s → %s: %s (%s)", releasecache.DisplayVersion(last.FromVersion), releasecache.DisplayVersion(last.TargetVersion), last.Result, last.FinishedAt)
		if last.Reason != "" {
			line += ": " + last.Reason
		}
		fmt.Fprintf(out, "Last update:     %s\n", line)
	}
	if record.LastCheck != nil {
		fmt.Fprintf(out, "Last check:      %s (%s)\n", record.LastCheck.Result, record.LastCheck.At)
	}
	if record.Held != nil {
		line := record.Held.Code
		if record.Held.Detail != "" {
			line += ": " + releasecache.DisplayVersionsIn(record.Held.Detail)
		}
		fmt.Fprintf(out, "Held (%s): %s\n", record.Held.Night, line)
	}
	for _, failed := range record.Failed {
		fmt.Fprintf(out, "Not retried:     %s (%s %s)\n", releasecache.DisplayVersion(failed.Version), failed.Result, failed.At)
	}
}

func mustYAML(value map[string]interface{}) []byte {
	encoded, _ := json.Marshal(value) // JSON is YAML
	return encoded
}

func readSystemAutoRecord(path string) *systemAutoRecord {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var record systemAutoRecord
	if json.Unmarshal(raw, &record) != nil || record.Schema != systemAutoRecordSchema {
		return nil
	}
	return &record
}

// updatesConfig reads and patches youeye.yaml through the Spine API's socket.
type updatesConfig struct {
	do func(method, path string, body []byte) (int, []byte, error)
}

var updatesConfigClient = updatesConfig{do: spineSocketRequest}

func (c updatesConfig) get() (map[string]interface{}, error) {
	status, body, err := c.do(http.MethodGet, "/api/config", nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("the Spine API answered %d: %s", status, strings.TrimSpace(string(body)))
	}
	var out map[string]interface{}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("the Spine API's settings can't be read: %w", err)
	}
	return out, nil
}

func (c updatesConfig) patch(change map[string]interface{}) error {
	encoded, err := json.Marshal(change)
	if err != nil {
		return err
	}
	status, body, err := c.do(http.MethodPatch, "/api/config", encoded)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		var refusal struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(body, &refusal) == nil && refusal.Error != "" {
			return fmt.Errorf("%s", refusal.Error)
		}
		return fmt.Errorf("the Spine API answered %d", status)
	}
	return nil
}

func spineSocketRequest(method, path string, body []byte) (int, []byte, error) {
	client := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", GetConfig().API.SocketPath)
	}}}
	request, err := http.NewRequest(method, "http://youeye"+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := client.Do(request)
	if err != nil {
		return 0, nil, fmt.Errorf("the Spine API does not answer (is youeye.service running?): %w", err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	return response.StatusCode, data, err
}
