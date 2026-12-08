package cmd

import (
	"fmt"
	"regexp"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var appIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// appSuggestionsCmd lists the connections the Control Panel suggests (`/api/suggestions`).
var appSuggestionsCmd = &cobra.Command{
	Use:   "suggestions",
	Short: "List suggested app connections",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		items, err := controlClient.GetArray("/api/suggestions")
		if err != nil {
			return err
		}
		var rows [][]string
		for _, item := range items {
			s, ok := item.(map[string]interface{})
			if !ok || s["type"] != "bridge" {
				continue
			}
			ready := "waiting for " + firstOf(s, "targetAppId")
			if installed, _ := s["targetInstalled"].(bool); installed {
				ready = "ready"
			}
			rows = append(rows, []string{firstOf(s, "fromAppId"), firstOf(s, "targetAppId"), firstOf(s, "scope"), ready})
		}
		if len(rows) == 0 {
			output.Info("No suggested connections")
			return nil
		}
		output.Table([]string{"FROM", "TO", "SCOPE", "STATE"}, rows)
		return nil
	},
}

// appConnectCmd approves one suggested connection, as the Connect button does: the network grant, then the
// consumer's connect setup file. The Control Panel answers when that file has run, which can take minutes (Nextcloud's
// ONLYOFFICE step retries up to 8), so it waits as long as the other routes that answer when their work is done.
// For a pair that is already connected it runs that setup again: the retry after a failed setup.
var appConnectCmd = &cobra.Command{
	Use:   "connect <from-app> <to-app>",
	Short: "Approve a suggested connection between two installed apps, or set a connected pair up again",
	Args:  cobra.ExactArgs(2),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		from, to := args[0], args[1]
		if !appIDPattern.MatchString(from) || !appIDPattern.MatchString(to) {
			return fmt.Errorf("app ids are lowercase letters, digits and dashes")
		}
		result, err := controlClient.PostLong("/api/suggestions", map[string]interface{}{
			"action": "approve",
			"id":     "bridge-" + from + "-" + to,
			// The pair itself: app ids hold dashes, so the id alone can name two pairs.
			"from": from,
			"to":   to,
		})
		if err != nil {
			return err
		}
		if ok, _ := result["ok"].(bool); !ok {
			return fmt.Errorf("the connection %s → %s was not approved", from, to)
		}
		for _, line := range connectRestartedLines(result) {
			output.Info(line)
		}
		if err := connectSetupFailure(from, to, result); err != nil {
			return err
		}
		output.Success(connectResultMessage(from, to, result))
		return nil
	},
}

// connectResultMessage says what an approval did: wired now, or approved and waiting for an app to start
// (its connect file runs then) or for the target to be installed. A Control Panel that sends no state wired it.
func connectResultMessage(from, to string, result map[string]interface{}) string {
	waitingFor, _ := result["waitingFor"].(string)
	if waitingFor == "" {
		waitingFor = to
	}
	switch result["state"] {
	case "waiting-start":
		return fmt.Sprintf("Connection approved; it is set up when %s starts", waitingFor)
	case "waiting-install":
		return fmt.Sprintf("Connection approved; it is set up when %s is installed", waitingFor)
	}
	return fmt.Sprintf("Connected %s → %s", from, to)
}

// connectRestartedLines says which apps the approval restarted to finish the connection: an app whose image has no
// DHCP client takes its connection's network interface when it starts (`restarted` in the answer, app ids).
func connectRestartedLines(result map[string]interface{}) []string {
	restarted, _ := result["restarted"].([]interface{})
	var lines []string
	for _, item := range restarted {
		if app, ok := item.(string); ok && appIDPattern.MatchString(app) {
			lines = append(lines, app+" restarted to finish the connection")
		}
	}
	return lines
}

// connectSetupFailure is the error for a connection that was made but whose connect setup file failed: the
// command exits non-zero with the step and the Control Panel's redacted reason. Nil for any other answer.
func connectSetupFailure(from, to string, result map[string]interface{}) error {
	if result["state"] != "setup-failed" {
		return nil
	}
	reason, _ := result["reason"].(string)
	if reason == "" {
		reason = "the cause is in the Control Panel journal"
	}
	at := ""
	if step, _ := result["step"].(string); step != "" {
		at = " at " + step
	}
	return fmt.Errorf("connected %s → %s, but setup failed%s: %s (fix the app, then run this command again)", from, to, at, reason)
}

func init() {
	appCmd.AddCommand(appSuggestionsCmd)
	appCmd.AddCommand(appConnectCmd)
}
