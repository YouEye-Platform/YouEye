package cmd

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/spf13/cobra"

	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// The sign-in the owner chooses for an app whose YouEye-made account is the one they use (manifest
// `credentials[].choose`): chosen at install with --sign-in, changed later with `youeye app sign-in` when the app
// takes a new one on a restart. A password is read only from standard input (hidden on a terminal), never from the
// command line, so it never shows in the shell history or the process list. The Control Panel checks every value.

// parseSignInSets turns repeated --sign-in <id>.username=<value> and --sign-in <id>.password=- into the install
// request's `signIn` ({ <id>: { username?, password? } }). A password given on the command line is refused; at most
// one value comes from standard input (stdinTaken names a --set that already reads it). Nothing is sent when one is
// refused.
func parseSignInSets(sets []string, stdinTaken string) (map[string]interface{}, error) {
	values := map[string]map[string]string{}
	fromStdin := stdinTaken
	for _, set := range sets {
		key, value, found := strings.Cut(set, "=")
		id, field, dotted := strings.Cut(key, ".")
		if !found || !dotted || (field != "username" && field != "password") {
			// Only the part before "=": a mistyped key may carry a password after it.
			return nil, fmt.Errorf("--sign-in %q: use --sign-in <id>.username=<name> or --sign-in <id>.password=- (the id is in the app's listing)", key)
		}
		if !inputName.MatchString(id) {
			return nil, fmt.Errorf("--sign-in %s: a sign-in id is 1-40 characters of a-z, 0-9 and _, starting with a letter", key)
		}
		if _, dup := values[id][field]; dup {
			return nil, fmt.Errorf("--sign-in %s is given twice", key)
		}
		if field == "password" && value != "-" {
			return nil, fmt.Errorf("--sign-in %s: a password is never given on the command line; use %s=- and type it (or pipe it in)", key, key)
		}
		if value == "-" {
			if fromStdin != "" {
				return nil, fmt.Errorf("%s=- and --sign-in %s=-: only one value can come from standard input", fromStdin, key)
			}
			fromStdin = "--sign-in " + key
			read, err := readStdinValue(key)
			if err != nil {
				return nil, err
			}
			value = read
		}
		if field == "username" {
			value = strings.TrimSpace(value)
		}
		if value == "" {
			return nil, fmt.Errorf("--sign-in %s: give a value (an empty password keeps the generated one: leave --sign-in out)", key)
		}
		if values[id] == nil {
			values[id] = map[string]string{}
		}
		values[id][field] = value
	}
	request := map[string]interface{}{}
	for id, fields := range values {
		entry := map[string]interface{}{}
		for field, value := range fields {
			entry[field] = value
		}
		request[id] = entry
	}
	return request, nil
}

// stdinSet names the first --set that reads its value from standard input (name=-), or "".
func stdinSet(sets []string) string {
	for _, set := range sets {
		if name, value, found := strings.Cut(set, "="); found && value == "-" {
			return "--set " + name
		}
	}
	return ""
}

var (
	appSignInUsername string
	appSignInPassword string
)

// signInChangeBody is the body of PUT /api/apps/<app>/sign-in: the entry id and what changes. --password takes only
// "-" (the password is then read from standard input); a value after it is refused before anything is read or sent.
func signInChangeBody(id string, usernameGiven bool, username string, passwordGiven bool, password string) (map[string]interface{}, error) {
	if !inputName.MatchString(id) {
		return nil, fmt.Errorf("%q is not a sign-in id: 1-40 characters of a-z, 0-9 and _, starting with a letter ('youeye app credentials <app>' lists them)", id)
	}
	if !usernameGiven && !passwordGiven {
		return nil, fmt.Errorf("give --username <name>, --password - or both")
	}
	if passwordGiven && password != "-" {
		return nil, fmt.Errorf("--password takes no value on the command line; use --password - and type it (or pipe it in)")
	}
	body := map[string]interface{}{"id": id}
	if usernameGiven {
		name := strings.TrimSpace(username)
		if name == "" {
			return nil, fmt.Errorf("--username: give a user name")
		}
		body["username"] = name
	}
	if passwordGiven {
		read, err := readStdinValue("the new password")
		if err != nil {
			return nil, err
		}
		if read == "" {
			return nil, fmt.Errorf("no password was given on standard input")
		}
		body["password"] = read
	}
	return body, nil
}

var appSignInCmd = &cobra.Command{
	Use:   "sign-in <app> <id>",
	Short: "Change the sign-in you chose for an app (user name, password or both)",
	Long: "Change the user name and/or password of an app's sign-in that you may choose ('youeye app credentials <app>'\n" +
		"shows its id). --password - reads the new password from standard input, hidden on a terminal; a password is\n" +
		"never given on the command line. The app's settings are rendered again and it restarts unless it is stopped;\n" +
		"apps connected to it with that password are set up again. A sign-in the app keeps in its own data is changed in\n" +
		"the app itself.",
	Args: cobra.ExactArgs(2),
	RunE: func(cmd *cobra.Command, args []string) error {
		body, err := signInChangeBody(args[1], cmd.Flags().Changed("username"), appSignInUsername,
			cmd.Flags().Changed("password"), appSignInPassword)
		if err != nil {
			return err
		}
		if err := requireCP(); err != nil {
			return err
		}
		data, err := controlClient.Put("/api/apps/"+url.PathEscape(args[0])+"/sign-in", body)
		if err != nil {
			return cpPlainError(err)
		}
		app := terminalText(args[0], false)
		message := "Sign-in " + terminalText(args[1], false) + " of " + app + " changed"
		if restarted, _ := data["restarted"].(bool); restarted {
			message += "; " + app + " restarted with it"
		}
		output.Success(message)
		if rewired, _ := data["rewired"].(bool); rewired {
			output.Info("Apps connected to " + app + " are set up again with the new password")
		}
		return nil
	},
}

func init() {
	appSignInCmd.Flags().StringVar(&appSignInUsername, "username", "", "The new user name")
	appSignInCmd.Flags().StringVar(&appSignInPassword, "password", "", "'-': read the new password from standard input (hidden on a terminal)")
	appInstallCmd.Flags().StringArrayVar(&appInstallSignIn, "sign-in", nil,
		"Choose the app's sign-in: <id>.username=<name>, or <id>.password=- to type the password (repeat for each; the app's listing names the ids)")
	appCmd.AddCommand(appSignInCmd)
}
