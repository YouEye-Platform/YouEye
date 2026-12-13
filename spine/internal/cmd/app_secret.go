package cmd

import (
	"fmt"
	"net/url"
	"regexp"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// appSecretNamePattern is the Control Panel's app secret name (isAppSecretName).
var appSecretNamePattern = regexp.MustCompile(`^[a-z0-9_]{1,40}$`)

var appSecretYes bool

var appSecretCmd = &cobra.Command{
	Use:   "secret",
	Short: "Manage an app's generated secrets",
}

// appSecretGenerateCmd makes a value for a secret the installed version of an app uses but the box has none of: an
// update stops on such a secret, since the app's data may need the old value. The value is never printed.
var appSecretGenerateCmd = &cobra.Command{
	Use:   "generate <app> <name>",
	Short: "Generate a secret an app update stopped on",
	Long: `Generate a secret that the installed version of an app uses but that is missing on this box, when an update
of the app stopped on it ("installed-secret-missing"). Data the app saved with the old value (an encryption key, a
session secret) can become unreadable with a new one: restore the app from a backup made before the secret went
missing when you can. Run this only when you know nothing used the old value, and confirm with --yes. A secret that
has a value is never replaced. The value is not printed; the app's next update uses it.`,
	Args: cobra.ExactArgs(2),
	RunE: func(cmd *cobra.Command, args []string) error {
		message, err := generateAppSecret(args[0], args[1], appSecretYes, func(path string, body map[string]interface{}) error {
			if err := requireCP(); err != nil {
				return err
			}
			_, err := controlClient.Post(path, body)
			return cpPlainError(err)
		})
		if err != nil {
			return err
		}
		output.Success(message)
		return nil
	},
}

// generateAppSecret checks the arguments, stops without --yes, and asks the Control Panel (post) to generate the
// secret; it returns the line to print on success.
func generateAppSecret(appID, name string, yes bool, post func(path string, body map[string]interface{}) error) (string, error) {
	if !appIDPattern.MatchString(appID) {
		return "", fmt.Errorf("%q is not an app name", appID)
	}
	if !appSecretNamePattern.MatchString(name) {
		return "", fmt.Errorf("%q is not a secret name (lowercase letters, digits and _)", name)
	}
	if !yes {
		return "", fmt.Errorf("a new value for %s can make data %s saved with the old one unreadable; restore %s from a "+
			"backup made before it went missing if you can. If you know nothing used it, run again with --yes", name, appID, appID)
	}
	if err := post("/api/apps/"+url.PathEscape(appID)+"/secrets", map[string]interface{}{"generate": name}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Generated the secret %s of %s (its value is not shown). Update %s again: youeye app update %s", name, appID, appID, appID), nil
}

func init() {
	appSecretGenerateCmd.Flags().BoolVarP(&appSecretYes, "yes", "y", false, "Confirm that nothing used the secret's old value")
	appSecretCmd.AddCommand(appSecretGenerateCmd)
	appCmd.AddCommand(appSecretCmd)
}
