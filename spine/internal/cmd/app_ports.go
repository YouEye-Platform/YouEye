package cmd

import (
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// youeye app ports <app>: the ports an app has open on the box, and the owner's changes to them. Devices in the home
// connect to these (a voice server, an MQTT broker, a game server); the app's own sign-in protects them.
var (
	appPortsOpen    []string
	appPortsClose   []string
	appPortsAdd     []string
	appInstallPorts []string
)

var appPortsCmd = &cobra.Command{
	Use:   "ports <app>",
	Short: "List an app's ports on the box, or open, close, renumber or add one",
	Long: `Lists the ports an app has open on the box's address, and the ones it declares that are closed.

  --open <name>              open a port the app declares, on its usual number
  --open <name>=<number>     open it (or move it) to another port of the box
  --close <name>             close a port
  --add <container>:<tcp|udp|both>:<app port>=<box port>[:<name>]
                             open another port of one of the app's containers

Changes apply at once, without restarting the app. Devices in your home connect to these ports and sign in with the
app's own login: YouEye's sign-in does not cover them.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		changes, err := portChanges(appPortsOpen, appPortsClose, appPortsAdd)
		if err != nil {
			return err
		}
		if err := requireCP(); err != nil {
			return err
		}
		path := "/api/apps/" + url.PathEscape(args[0]) + "/ports"
		var data map[string]interface{}
		if len(changes) == 0 {
			if data, err = controlClient.Get(path); err != nil {
				return cpPlainError(err)
			}
		}
		for _, change := range changes {
			if data, err = controlClient.Put(path, change); err != nil {
				return portRefusal(err)
			}
		}
		printAppPorts(args[0], data)
		return nil
	},
}

// portChanges turns the flags into the Control Panel's change bodies, in the order close, open, add.
func portChanges(open, closeNames, add []string) ([]map[string]interface{}, error) {
	changes := []map[string]interface{}{}
	for _, name := range closeNames {
		if !portNamePattern(name) {
			return nil, fmt.Errorf("--close %q: give the port's name (from 'youeye app ports <app>')", name)
		}
		changes = append(changes, map[string]interface{}{"action": "close", "name": name})
	}
	for _, value := range open {
		name, number, hasNumber := strings.Cut(value, "=")
		if !portNamePattern(name) {
			return nil, fmt.Errorf("--open %q: give the port's name, and =<number> to use another port of the box", value)
		}
		change := map[string]interface{}{"action": "open", "name": name}
		if hasNumber {
			host, err := boxPort(number)
			if err != nil {
				return nil, fmt.Errorf("--open %s: %w", name, err)
			}
			change["host"] = host
		}
		changes = append(changes, change)
	}
	for _, value := range add {
		change, err := portAddition(value)
		if err != nil {
			return nil, fmt.Errorf("--add %q: %w", value, err)
		}
		changes = append(changes, change)
	}
	return changes, nil
}

// portAddition reads <container>:<tcp|udp|both>:<app port>=<box port>[:<name>].
func portAddition(value string) (map[string]interface{}, error) {
	format := errors.New("write it as <container>:<tcp|udp|both>:<app port>=<box port>, e.g. main:udp:27015=27015")
	parts := strings.Split(value, ":")
	if len(parts) < 3 || len(parts) > 4 {
		return nil, format
	}
	appPort, box, ok := strings.Cut(parts[2], "=")
	if !ok {
		return nil, format
	}
	if !portNamePattern(parts[0]) {
		return nil, errors.New("the container is main or the name of one of the app's others")
	}
	protocol := parts[1]
	if protocol != "tcp" && protocol != "udp" && protocol != "both" {
		return nil, errors.New("the protocol is tcp, udp or both")
	}
	containerPort, err := strconv.Atoi(appPort)
	if err != nil || containerPort < 1 || containerPort > 65535 {
		return nil, errors.New("the app's port is a whole number from 1 to 65535")
	}
	host, err := boxPort(box)
	if err != nil {
		return nil, err
	}
	change := map[string]interface{}{"action": "add", "container": parts[0], "protocol": protocol, "containerPort": containerPort, "host": host}
	if len(parts) == 4 {
		if !portNamePattern(parts[3]) {
			return nil, errors.New("a port's name is lowercase letters, digits and dashes")
		}
		change["name"] = parts[3]
	}
	return change, nil
}

// installPortChoices reads `--port <name>=<number>|closed` into the install request's `ports`.
func installPortChoices(values []string) (map[string]interface{}, error) {
	if len(values) == 0 {
		return nil, nil
	}
	choices := map[string]interface{}{}
	for _, value := range values {
		name, choice, ok := strings.Cut(value, "=")
		if !ok || !portNamePattern(name) {
			return nil, fmt.Errorf("--port %q: write it as <name>=<number> or <name>=closed", value)
		}
		if _, twice := choices[name]; twice {
			return nil, fmt.Errorf("--port %s is given twice", name)
		}
		if choice == "closed" {
			choices[name] = "closed"
			continue
		}
		host, err := boxPort(choice)
		if err != nil {
			return nil, fmt.Errorf("--port %s: %w", name, err)
		}
		choices[name] = host
	}
	return choices, nil
}

func boxPort(text string) (int, error) {
	port, err := strconv.Atoi(text)
	if err != nil || port < 1024 || port > 65535 {
		return 0, errors.New("a port of the box is a whole number from 1024 to 65535")
	}
	return port, nil
}

func portNamePattern(name string) bool {
	if name == "" || len(name) > 30 || name[0] == '-' {
		return false
	}
	for _, r := range name {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
			return false
		}
	}
	return true
}

// portRefusal shows the Control Panel's refusal of a port (taken by another app, kept for the box) by its message.
func portRefusal(err error) error {
	var answer *controlapi.HTTPError
	if errors.As(err, &answer) && strings.HasPrefix(answer.Field("code"), "port-") {
		message := terminalText(answer.Field("error"), true)
		if answer.Field("code") == "port-taken" || answer.Field("code") == "port-reserved" {
			message += ". Choose another number, or see the ports in use with: youeye app ports <app>"
		}
		return errors.New(message)
	}
	return cpPlainError(err)
}

// installRefusal: a port refusal of an install says how to choose another number; others as before.
func installRefusal(err error) error {
	var answer *controlapi.HTTPError
	if errors.As(err, &answer) && strings.HasPrefix(answer.Field("code"), "port-") {
		message := terminalText(answer.Field("error"), true)
		if name := terminalText(answer.Field("portName"), false); name != "" {
			message += fmt.Sprintf(". Install with --port %s=<another number>, or --port %s=closed", name, name)
		}
		return errors.New(message)
	}
	return newerYouEyeRefusal(err)
}

func printAppPorts(appName string, data map[string]interface{}) {
	output.Section("Ports of " + terminalText(appName, false))
	list, _ := data["ports"].([]interface{})
	rows := appPortRows(list, textOf(data, "boxAddress"))
	if len(rows) == 0 {
		output.Info("This app has no ports on the box.")
	} else {
		output.Table([]string{"PORT", "PROTOCOL", "BOX PORT", "APP PORT", "STATE", "ADDRESS"}, rows)
	}
	if noWeb, _ := data["noWebAddress"].(bool); noWeb {
		output.Info("This app has no web page: people connect to its ports from their own programs.")
	}
	if hostname := textOf(data, "hostname"); hostname != "" && len(rows) > 0 {
		output.Info("Devices can also use the name " + hostname + " with the port.")
	}
	if len(rows) > 0 {
		output.Info("Devices sign in with the app's own login; YouEye's sign-in does not cover these ports.")
	}
}

func appPortRows(list []interface{}, address string) [][]string {
	rows := [][]string{}
	ports := []map[string]interface{}{}
	for _, item := range list {
		if port, ok := item.(map[string]interface{}); ok {
			ports = append(ports, port)
		}
	}
	sort.SliceStable(ports, func(i, j int) bool { return numberOf(ports[i], "host") < numberOf(ports[j], "host") })
	for _, port := range ports {
		state, at := "closed", "-"
		if open, _ := port["open"].(bool); open {
			state = "open"
			if address != "" {
				at = fmt.Sprintf("%s:%d", address, numberOf(port, "host"))
			}
		}
		name := textOf(port, "name")
		if container := textOf(port, "container"); container != "" && container != "main" {
			name += " (" + container + ")"
		}
		rows = append(rows, []string{name, protocolText(textOf(port, "protocol")), strconv.Itoa(numberOf(port, "host")),
			strconv.Itoa(numberOf(port, "containerPort")), state, at})
	}
	return rows
}

func protocolText(protocol string) string {
	switch protocol {
	case "both":
		return "TCP+UDP"
	case "tcp", "udp":
		return strings.ToUpper(protocol)
	}
	return protocol
}

func numberOf(m map[string]interface{}, key string) int {
	if value, ok := m[key].(float64); ok {
		return int(value)
	}
	return 0
}

func init() {
	appPortsCmd.Flags().StringArrayVar(&appPortsOpen, "open", nil, "Open a port: <name> or <name>=<box port> (repeatable)")
	appPortsCmd.Flags().StringArrayVar(&appPortsClose, "close", nil, "Close a port by its name (repeatable)")
	appPortsCmd.Flags().StringArrayVar(&appPortsAdd, "add", nil, "Open another port: <container>:<tcp|udp|both>:<app port>=<box port>[:<name>] (repeatable)")
	appInstallCmd.Flags().StringArrayVar(&appInstallPorts, "port", nil, "Choose a port's number on the box, or leave it closed: <name>=<number> or <name>=closed (repeatable)")
}
