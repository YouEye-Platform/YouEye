package cmd

import (
	"fmt"
	"net/url"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// youeye app auto-update <app> [on|off]: whether the nightly automatic app updates take this app. "on" follows the
// box's switch (youeye updates); "off" keeps the app on its version until you update it yourself.
var appAutoUpdateCmd = &cobra.Command{
	Use:   "auto-update <app> [on|off]",
	Short: "Show whether an app updates automatically at night, or turn that on or off",
	Long: `Shows whether an app takes its updates automatically at night, or changes it:

  on     the app updates automatically, a day after its update comes out, when the box's automatic app updates
         are on (youeye updates)
  off    the app stays on its version until you update it yourself

Turning it off or on changes nothing else and restarts nothing.`,
	Args: cobra.RangeArgs(1, 2),
	RunE: func(cmd *cobra.Command, args []string) error {
		var change map[string]interface{}
		if len(args) == 2 {
			var err error
			if change, err = autoUpdateChange(args[1]); err != nil {
				return err
			}
		}
		if err := requireCP(); err != nil {
			return err
		}
		path := "/api/apps/" + url.PathEscape(args[0]) + "/auto-update"
		var data map[string]interface{}
		var err error
		if change == nil {
			data, err = controlClient.Get(path)
		} else {
			data, err = controlClient.Patch(path, change)
		}
		if err != nil {
			return cpPlainError(err)
		}
		output.StatusLine("Update automatically", autoUpdateState(data), "")
		return nil
	},
}

// autoUpdateChange turns on/off into the Control Panel's change body.
func autoUpdateChange(value string) (map[string]interface{}, error) {
	switch value {
	case "on":
		return map[string]interface{}{"autoUpdate": true}, nil
	case "off":
		return map[string]interface{}{"autoUpdate": false}, nil
	}
	return nil, fmt.Errorf("%q: use on or off", terminalText(value, false))
}

// autoUpdateState is the status line's state of `youeye app auto-update`.
func autoUpdateState(data map[string]interface{}) string {
	if on, _ := data["autoUpdate"].(bool); on {
		return "on (when the box's automatic app updates are on)"
	}
	return "off: you update this app yourself"
}
