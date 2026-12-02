package cmd

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"strings"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// The values the owner types for an app (manifest `inputs:`): API keys, client IDs and secrets. They are given with
// --set name=value on install and update, and seen or changed with `youeye app inputs`. `name=-` reads the value from
// standard input (hidden when it is a terminal), so a secret never shows in the shell history or the process list.

var inputName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)

// maxInputBytes matches the Control Panel's limit; it checks again.
const maxInputBytes = 4096

// inputReader is where `name=-` values come from (tests replace it).
var inputReader io.Reader = os.Stdin

// readStdinValue reads one value for `name=-`: hidden with a prompt on a terminal, else the first line.
func readStdinValue(name string) (string, error) {
	if file, ok := inputReader.(*os.File); ok && term.IsTerminal(int(file.Fd())) {
		fmt.Fprintf(os.Stderr, "Value for %s: ", name)
		value, err := term.ReadPassword(int(file.Fd()))
		fmt.Fprintln(os.Stderr)
		if err != nil {
			return "", fmt.Errorf("reading the value for %s: %w", name, err)
		}
		return string(value), nil
	}
	line, err := bufio.NewReader(inputReader).ReadString('\n')
	if err != nil && err != io.EOF {
		return "", fmt.Errorf("reading the value for %s: %w", name, err)
	}
	return strings.TrimRight(line, "\r\n"), nil
}

// parseInputSets turns repeated --set name=value into the values to send. The value is everything after the first
// '=' (it may hold '=' itself). With allowEmpty, `name=` clears an optional input (null); otherwise a value is
// needed. At most one `name=-`, since standard input is read once. Nothing is sent when one is refused.
func parseInputSets(sets []string, allowEmpty bool) (map[string]interface{}, error) {
	values := map[string]interface{}{}
	fromStdin := ""
	for _, set := range sets {
		name, value, found := strings.Cut(set, "=")
		if !found {
			return nil, fmt.Errorf("--set %q: use --set name=value (or name=- to type it)", name)
		}
		if !inputName.MatchString(name) {
			return nil, fmt.Errorf("--set %q: an input name is 1-40 characters of a-z, 0-9 and _, starting with a letter", name)
		}
		if _, dup := values[name]; dup {
			return nil, fmt.Errorf("--set %s is given twice", name)
		}
		if value == "-" {
			if fromStdin != "" {
				return nil, fmt.Errorf("--set %s=- and %s=-: only one value can come from standard input", fromStdin, name)
			}
			fromStdin = name
			read, err := readStdinValue(name)
			if err != nil {
				return nil, err
			}
			value = read
		}
		value = strings.TrimSpace(value)
		if strings.ContainsAny(value, "\n\r") || strings.ContainsFunc(value, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
			return nil, fmt.Errorf("--set %s: the value must be one line without control characters", name)
		}
		if strings.Contains(value, `\`) || strings.HasPrefix(value, `"`) || strings.HasPrefix(value, "'") {
			return nil, fmt.Errorf("--set %s: the value cannot hold a backslash or start with a quote", name)
		}
		if len(value) > maxInputBytes {
			return nil, fmt.Errorf("--set %s: the value is longer than %d bytes", name, maxInputBytes)
		}
		if value == "" {
			if !allowEmpty {
				return nil, fmt.Errorf("--set %s: give a value (or name=- to type it)", name)
			}
			values[name] = nil
			continue
		}
		values[name] = value
	}
	return values, nil
}

var appInputSets []string

var appInputsCmd = &cobra.Command{
	Use:   "inputs <app>",
	Short: "Show or change the values you gave an app (API keys, client IDs)",
	Long: "Show the values an app asked for when you installed it; a secret one shows only whether it is set.\n" +
		"--set name=value changes one (name= clears an optional one; name=- types it without echo). A change\n" +
		"renders the app's settings again and restarts it unless it is stopped.",
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		values, err := parseInputSets(appInputSets, true)
		if err != nil {
			return err
		}
		if err := requireCP(); err != nil {
			return err
		}
		path := "/api/apps/" + url.PathEscape(args[0]) + "/inputs"
		var data map[string]interface{}
		if len(values) > 0 {
			data, err = controlClient.Put(path, map[string]interface{}{"inputs": values})
		} else {
			data, err = controlClient.Get(path)
		}
		if err != nil {
			return cpPlainError(err)
		}
		printAppInputs(args[0], data)
		if len(values) > 0 {
			if restarted, _ := data["restarted"].(bool); restarted {
				output.Success("Saved; " + terminalText(args[0], false) + " restarted with the new values")
			} else {
				output.Success("Saved")
			}
		}
		return nil
	},
}

func printAppInputs(app string, data map[string]interface{}) {
	inputs, _ := data["inputs"].([]interface{})
	if len(inputs) == 0 {
		output.Info(terminalText(app, false) + " asks for no values")
		return
	}
	rows := [][]string{}
	for _, raw := range inputs {
		input, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		required := "optional"
		if yes, _ := input["required"].(bool); yes {
			required = "required"
		}
		set, _ := input["set"].(bool)
		value := ""
		if secret, _ := input["secret"].(bool); secret {
			value = "(secret, not set)"
			if set {
				value = "(secret, set)"
			}
		} else if text, ok := input["value"].(string); ok {
			value = terminalText(text, false)
			if !set && text != "" {
				value += " (default)"
			}
		}
		rows = append(rows, []string{terminalText(str(input, "name"), false), terminalText(str(input, "label"), false), required, value})
	}
	output.Table([]string{"NAME", "LABEL", "", "VALUE"}, rows)
}

// inputRefusal shows an install refused for its values (400 input-required or input-invalid) as the Control Panel's
// message, then each value it still needs: its label, help and where to get it. Nil for any other error.
func inputRefusal(err error) error {
	var answer *controlapi.HTTPError
	if !errors.As(err, &answer) {
		return nil
	}
	if code := answer.Field("code"); code != "input-required" && code != "input-invalid" {
		return nil
	}
	message := terminalText(answer.Field("error"), true)
	if message == "" {
		return nil
	}
	var body struct {
		Inputs []struct {
			Name   string `json:"name"`
			Label  string `json:"label"`
			Help   string `json:"help"`
			Link   string `json:"link"`
			Secret bool   `json:"secret"`
		} `json:"inputs"`
	}
	_ = json.Unmarshal(answer.Body, &body)
	lines := []string{message}
	for _, input := range body.Inputs {
		line := "  " + terminalText(input.Name, false) + ": " + terminalText(input.Label, false)
		if input.Secret {
			line += " (secret: --set " + terminalText(input.Name, false) + "=- types it without echo)"
		}
		if input.Help != "" {
			line += ". " + terminalText(input.Help, false)
		}
		if input.Link != "" {
			line += " Where to get it: " + terminalText(input.Link, false)
		}
		lines = append(lines, line)
	}
	return errors.New(strings.Join(lines, "\n"))
}
