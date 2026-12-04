package cmd

import (
	"fmt"
	"net/url"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// youeye app network <app> [--lan on|off]: whether an app may reach devices on the home network, and the owner's
// change to it. The change applies at once, without restarting the app; Connections to other apps and the app's own
// web page work either way.
var appNetworkLAN string

var appNetworkCmd = &cobra.Command{
	Use:   "network <app>",
	Short: "Show whether an app may reach devices on your home network, or turn that on or off",
	Long: `Shows whether an app may reach the internet and devices on your home network (a NAS, a printer, a media
player), or changes the home network part:

  --lan on     the app may reach devices on your home network
  --lan off    it may not (it still reaches its Connections, its own web page and YouEye ID)

New installs reach the home network only when the app asks for it. Apps installed before the switch existed keep
reaching it until you turn it off.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		change, err := lanChange(appNetworkLAN)
		if err != nil {
			return err
		}
		if err := requireCP(); err != nil {
			return err
		}
		path := "/api/apps/" + url.PathEscape(args[0]) + "/network"
		var data map[string]interface{}
		if change == nil {
			data, err = controlClient.Get(path)
		} else {
			data, err = controlClient.Post(path, change)
		}
		if err != nil {
			return cpPlainError(err)
		}
		printAppNetwork(args[0], data)
		return nil
	},
}

func init() {
	appNetworkCmd.Flags().StringVar(&appNetworkLAN, "lan", "", "on or off: whether the app may reach devices on your home network")
}

// lanChange turns --lan into the Control Panel's change body (nil: no change asked).
func lanChange(value string) (map[string]interface{}, error) {
	switch value {
	case "":
		return nil, nil
	case "on":
		return map[string]interface{}{"lanAccess": true}, nil
	case "off":
		return map[string]interface{}{"lanAccess": false}, nil
	}
	return nil, fmt.Errorf("--lan %q: use on or off", terminalText(value, false))
}

// appNetworkLines are the status lines of `youeye app network`: label and state.
func appNetworkLines(data map[string]interface{}) [][2]string {
	lines := [][2]string{}
	switch internet := data["internet"].(type) {
	case bool:
		state := "no"
		if internet {
			state = "yes"
		}
		lines = append(lines, [2]string{"Internet", state})
	default:
		lines = append(lines, [2]string{"Internet", "no network of its own"})
	}
	home := "no"
	if on, _ := data["lanAccess"].(bool); on {
		home = "yes"
	}
	if joined, _ := data["joined"].(bool); joined {
		home = "yes: it is on your home network with its own address"
	} else if recorded, _ := data["recorded"].(bool); !recorded {
		home += " (installed before this choice existed)"
	}
	lines = append(lines, [2]string{"Home network", home})
	if reason := textOf(data, "reason"); reason != "" {
		lines = append(lines, [2]string{"Why the app asks", reason})
	}
	return lines
}

func printAppNetwork(appName string, data map[string]interface{}) {
	output.Section("Network of " + terminalText(appName, false))
	for _, line := range appNetworkLines(data) {
		output.StatusLine(line[0], line[1], "")
	}
	output.Info("Connections to other apps and the app's own web page work either way.")
}
