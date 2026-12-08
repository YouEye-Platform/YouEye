package cmd

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var userCmd = &cobra.Command{
	Use:   "user",
	Short: "Manage users",
}

var userListCmd = &cobra.Command{
	Use:   "list",
	Short: "List all users",
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		users, err := controlClient.GetArray("/api/people")
		if err != nil {
			return err
		}

		rows := [][]string{}
		for _, u := range users {
			user, ok := u.(map[string]interface{})
			if !ok {
				continue
			}
			name := firstOf(user, "username", "name")
			email := firstOf(user, "email")
			admin := firstOf(user, "isAdmin", "is_superuser")
			active := firstOf(user, "isActive", "is_active")
			if until := firstOf(user, "restorableUntil"); until != "" {
				active = "removed, restorable until " + removalDate(until)
			}
			rows = append(rows, []string{name, email, admin, active})
		}
		output.Table([]string{"USERNAME", "EMAIL", "ADMIN", "ACTIVE"}, rows)
		return nil
	},
}

var (
	userCreateEmail         string
	userCreateFirstName     string
	userCreateLastName      string
	userCreatePasswordStdin bool
)

var userCreateCmd = &cobra.Command{
	Use:   "create <username>",
	Short: "Create a new user",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		username := args[0]

		// With --password-stdin, stdin is the password: a prompt would read it as its answer (a missing
		// --last-name took the password as the last name, and creation failed with "password could not be read").
		if err := userCreateStdinCheck(userCreatePasswordStdin, userCreateFirstName, userCreateEmail); err != nil {
			return err
		}

		if userCreateFirstName == "" {
			fmt.Print("First name: ")
			scanner := bufio.NewScanner(os.Stdin)
			if scanner.Scan() {
				userCreateFirstName = strings.TrimSpace(scanner.Text())
			}
		}
		if userCreateFirstName == "" {
			return fmt.Errorf("first name is required")
		}

		if !cmd.Flags().Changed("last-name") && !userCreatePasswordStdin {
			fmt.Print("Last name (optional): ")
			scanner := bufio.NewScanner(os.Stdin)
			if scanner.Scan() {
				userCreateLastName = strings.TrimSpace(scanner.Text())
			}
		}

		if userCreateEmail == "" {
			fmt.Print("Email: ")
			scanner := bufio.NewScanner(os.Stdin)
			if scanner.Scan() {
				userCreateEmail = strings.TrimSpace(scanner.Text())
			}
		}

		var password, repeatPassword string
		if userCreatePasswordStdin {
			scanner := bufio.NewScanner(os.Stdin)
			if !scanner.Scan() {
				return fmt.Errorf("password could not be read from stdin")
			}
			password = scanner.Text()
			repeatPassword = password
		} else {
			password = readPassword("Password: ")
			repeatPassword = readPassword("Repeat password: ")
		}
		if password != repeatPassword {
			return fmt.Errorf("passwords do not match")
		}

		result, err := controlClient.Post("/api/people", map[string]interface{}{
			"username":       username,
			"firstName":      userCreateFirstName,
			"lastName":       userCreateLastName,
			"email":          userCreateEmail,
			"password":       password,
			"repeatPassword": repeatPassword,
		})
		if err != nil {
			return userRefusal(err)
		}
		output.Success("User created: " + createdUsername(result, username))
		return nil
	},
}

// createdUsername reads the name from the Control Panel's answer ({"user": {"username": …}}); the line used to
// read a top-level "username" that is not there and printed "User created: " with nothing after it.
func createdUsername(result map[string]interface{}, asked string) string {
	if user, ok := result["user"].(map[string]interface{}); ok {
		if name := str(user, "username"); name != "" {
			return name
		}
	}
	return asked
}

// userCreateStdinCheck: with --password-stdin nothing may be asked on stdin, so what a prompt would ask for must
// come as flags (the optional last name is then simply not asked for).
func userCreateStdinCheck(passwordStdin bool, firstName, email string) error {
	if passwordStdin && (firstName == "" || email == "") {
		return fmt.Errorf("with --password-stdin, give --first-name and --email as flags (stdin is the password)")
	}
	return nil
}

var (
	userDeleteRetainData bool
	userDeleteNow        bool
	userDeleteYes        bool
)

var userDeleteCmd = &cobra.Command{
	Use:   "delete <username>",
	Short: "Remove a user (can be undone for 7 days)",
	Long: `Remove a user: they can't sign in from now on and are signed out everywhere. The removal can be undone for
7 days (youeye user restore <user>); after that it is final. Their username and email stay taken while their data
is kept: apps find accounts by them, so a new user with either would get the old account.

A user whose data apps keep (an app with a folder or account per user) is refused until that data is decided on.
--retain-data retains it first, in every app: it stays on the box, held for no one, and the apps go on for everyone
else (the "retain" choice of an app's Access settings); youeye user restore hands it back within the 7 days. There
is no way to dispose of retained data: such an app can afterwards be removed only keeping its data. A user who
administers an app or installed one (its app-wide data is theirs) is still refused: transfer the app's administration
in its Access settings, and remove such an app (youeye app remove <app>) or retain its data there, which closes the
app, first.

--now makes the removal final at once (also for a user already removed): it can't be undone, and retained data stays
retained. It asks for --yes.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if userDeleteNow && !userDeleteYes {
			output.Warn("--now removes " + args[0] + " for good: they can never sign in again and can't be restored. " +
				"What apps keep for them stays kept.")
			fmt.Println("  To go on: youeye user delete " + args[0] + " --now --yes")
			return &ExitError{Code: 1}
		}
		if err := requireCP(); err != nil {
			return err
		}
		user, err := userByName(args[0])
		if err != nil {
			return err
		}

		query := []string{}
		if userDeleteRetainData {
			query = append(query, "retainData=true")
		}
		if userDeleteNow {
			query = append(query, "now=true")
		}
		path := "/api/people/" + firstOf(user, "pk", "id")
		if len(query) > 0 {
			path += "?" + strings.Join(query, "&")
		}
		result, err := controlClient.Delete(path)
		if err != nil {
			return userDeleteError(err, userDeleteRetainData)
		}
		if apps := stringList(result["retainedDataApps"]); len(apps) > 0 {
			output.Info("Retained their data in: " + strings.Join(apps, ", "))
		}
		if userDeleteNow {
			output.Success("Removed " + args[0] + " for good")
			return nil
		}
		output.Success("Removed " + args[0] + ": they can't sign in. Restorable until " +
			removalDate(str(result, "restorableUntil")) + ": youeye user restore " + args[0])
		return nil
	},
}

var userRestoreCmd = &cobra.Command{
	Use:   "restore <username>",
	Short: "Restore a removed user within 7 days of the removal",
	Long: `Restore a user removed with youeye user delete, within 7 days of the removal: they can sign in again, and
the data their removal retained comes back to them. An app whose data was deleted meanwhile (removed with its data)
is named as lost.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		user, err := userByName(args[0])
		if err != nil {
			return err
		}
		result, err := controlClient.Post("/api/people/"+firstOf(user, "pk", "id")+"/restore", map[string]interface{}{})
		if err != nil {
			return userDeleteError(err, true)
		}
		if apps := stringList(result["restoredApps"]); len(apps) > 0 {
			output.Info("Their data came back in: " + strings.Join(apps, ", "))
		}
		if apps := stringList(result["lostApps"]); len(apps) > 0 {
			output.Warn("Deleted meanwhile, can't come back: their data in " + strings.Join(apps, ", "))
		}
		output.Success("Restored " + args[0] + ": they can sign in again")
		return nil
	},
}

// userByName finds a user in the Control Panel's list (removed users included).
func userByName(username string) (map[string]interface{}, error) {
	users, err := controlClient.GetArray("/api/people")
	if err != nil {
		return nil, err
	}
	for _, u := range users {
		if user, ok := u.(map[string]interface{}); ok && firstOf(user, "username") == username {
			return user, nil
		}
	}
	return nil, fmt.Errorf("user '%s' not found", username)
}

func stringList(value interface{}) []string {
	items, _ := value.([]interface{})
	names := make([]string, 0, len(items))
	for _, item := range items {
		names = append(names, fmt.Sprint(item))
	}
	return names
}

// removalDate shows the Control Panel's date (RFC 3339) in the box's local time.
func removalDate(value string) string {
	at, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return value
	}
	return at.Local().Format("2006-01-02 15:04 MST")
}

// userRefusal is the Control Panel's own reason for a refused request about a user (a removed user's username or
// email, held while their data is kept, or one already taken), not the raw HTTP body.
func userRefusal(err error) error {
	return userDeleteError(err, true)
}

// userDeleteError: a refusal (409) says why in the Control Panel's own words, and how to go on when --retain-data can.
func userDeleteError(err error, retainData bool) error {
	var httpErr *controlapi.HTTPError
	if !errors.As(err, &httpErr) || httpErr.StatusCode != 409 || httpErr.Field("error") == "" {
		return err
	}
	message := httpErr.Field("error")
	if !retainData && httpErr.Field("code") == "disposition_required" && !strings.HasPrefix(message, "Appliance owner") {
		message += ". To retain the data apps keep for this user and remove them: youeye user delete <user> --retain-data"
	}
	return errors.New(message)
}

var userPasswordCmd = &cobra.Command{
	Use:   "password <username>",
	Short: "Set or reset a user's password",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		users, err := controlClient.GetArray("/api/people")
		if err != nil {
			return err
		}

		var userID string
		for _, u := range users {
			user, ok := u.(map[string]interface{})
			if !ok {
				continue
			}
			if firstOf(user, "username") == args[0] {
				userID = firstOf(user, "pk", "id")
				break
			}
		}
		if userID == "" {
			return fmt.Errorf("user '%s' not found", args[0])
		}

		password := readPassword("New password: ")

		_, err = controlClient.Post("/api/people/"+userID+"/password", map[string]interface{}{
			"password":       password,
			"repeatPassword": password,
		})
		if err != nil {
			return err
		}
		output.Success("Password updated for " + args[0])
		return nil
	},
}

var userInfoCmd = &cobra.Command{
	Use:   "info <username>",
	Short: "Show user details",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		users, err := controlClient.GetArray("/api/people")
		if err != nil {
			return err
		}

		for _, u := range users {
			user, ok := u.(map[string]interface{})
			if !ok {
				continue
			}
			if firstOf(user, "username") == args[0] {
				output.Section("User: " + args[0])
				output.StatusLine("Username", firstOf(user, "username"), "")
				output.StatusLine("Email", firstOf(user, "email"), "")
				output.StatusLine("Name", firstOf(user, "name"), "")
				output.StatusLine("Admin", firstOf(user, "isAdmin", "is_superuser"), "")
				output.StatusLine("Active", firstOf(user, "isActive", "is_active"), "")
				if until := firstOf(user, "restorableUntil"); until != "" {
					output.StatusLine("Removed", "restorable until "+removalDate(until)+": youeye user restore "+args[0], "")
				}
				if reason := firstOf(user, "removalError"); reason != "" {
					output.StatusLine("Removal waiting", reason, "")
				}
				return nil
			}
		}
		return fmt.Errorf("user '%s' not found", args[0])
	},
}

func init() {
	userCreateCmd.Flags().StringVar(&userCreateFirstName, "first-name", "", "User first name")
	userCreateCmd.Flags().StringVar(&userCreateLastName, "last-name", "", "User last name (optional)")
	userCreateCmd.Flags().StringVar(&userCreateEmail, "email", "", "User email address")
	userCreateCmd.Flags().BoolVar(&userCreatePasswordStdin, "password-stdin", false, "Read one password from stdin without echoing it in arguments")

	userDeleteCmd.Flags().BoolVar(&userDeleteRetainData, "retain-data", false, "Retain (quarantine) the data apps keep for this user, then remove them")
	userDeleteCmd.Flags().BoolVar(&userDeleteNow, "now", false, "Make the removal final at once: it can't be undone (asks for --yes)")
	userDeleteCmd.Flags().BoolVar(&userDeleteYes, "yes", false, "Confirm --now")

	userCmd.AddCommand(userListCmd)
	userCmd.AddCommand(userCreateCmd)
	userCmd.AddCommand(userDeleteCmd)
	userCmd.AddCommand(userRestoreCmd)
	userCmd.AddCommand(userPasswordCmd)
	userCmd.AddCommand(userInfoCmd)
}

// readPassword prompts for a password with echo disabled via stty.
func readPassword(prompt string) string {
	fmt.Print(prompt)
	exec.Command("stty", "-echo", "-F", "/dev/stdin").Run()
	scanner := bufio.NewScanner(os.Stdin)
	var pw string
	if scanner.Scan() {
		pw = scanner.Text()
	}
	exec.Command("stty", "echo", "-F", "/dev/stdin").Run()
	fmt.Println()
	return pw
}
