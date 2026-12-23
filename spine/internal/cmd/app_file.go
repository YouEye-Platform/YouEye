package cmd

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var (
	appFileTrusted      bool
	appFileAllowSetup   bool
	appFileAllowFolders bool
	appFilePublic       bool
	appFileSets         []string
	appFilePorts        []string
)

// appInstallFileCmd installs an app from a .youeye-app file, or updates the app it holds when that app is installed
// from files already: the file is uploaded to the Control Panel, which checks it (its manifest, its setup files and
// the image it carries against the manifest's digest); then its image is loaded and the app installed or updated as
// any app is, with its rollback.
var appInstallFileCmd = &cobra.Command{
	Use:   "install-file <path>",
	Short: "Install or update an app from a .youeye-app file",
	Long: `Install the app in a .youeye-app file (an app's manifest, its setup files and its image in one file), or update
it when it is installed from a file already and this file holds a newer version. YouEye checks the file but cannot
tell who made it: say that you trust it with --i-trust-this-file, and allow its setup files with --allow-setup when it
has any. An app installed from a market or an address is updated from a file only after
'youeye app source <name> file'.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if !appFileTrusted {
			return fmt.Errorf("YouEye cannot tell who made an app file; add --i-trust-this-file to install it")
		}
		inputs, err := parseInputSets(appFileSets, false)
		if err != nil {
			return err
		}
		ports, err := installPortChoices(appFilePorts)
		if err != nil {
			return err
		}
		file, err := os.Open(args[0])
		if err != nil {
			return err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%s is not a file", args[0])
		}
		if err := requireCP(); err != nil {
			return err
		}

		output.Info(fmt.Sprintf("Uploading %s (%s)...", filepath.Base(args[0]), humanBytes(info.Size())))
		preview, err := controlClient.PostFile("/api/market/app-file/upload?name="+url.QueryEscape(filepath.Base(args[0])), file, info.Size())
		if err != nil {
			return cpPlainError(err)
		}
		token := textOf(preview, "token")
		app, _ := preview["app"].(map[string]interface{})
		appID := textOf(app, "id")
		if token == "" || !appIDPattern.MatchString(appID) {
			return fmt.Errorf("the Control Panel answered without the app the file holds")
		}
		update := textOf(preview, "mode") == "update"
		output.Info(fmt.Sprintf("The file holds %s %s", terminalText(textOf(app, "name", "id"), false), terminalText(textOf(app, "version"), false)))
		if setups := setupNames(preview); len(setups) > 0 && !appFileAllowSetup {
			_, _ = controlClient.Delete("/api/market/app-file/" + url.PathEscape(token))
			return fmt.Errorf("this app runs setup files inside its containers (%s); add --allow-setup to allow them", strings.Join(setups, ", "))
		}

		added, err := controlClient.PostLong("/api/market/app-file/"+url.PathEscape(token), map[string]interface{}{"allowSetup": appFileAllowSetup})
		if err != nil {
			return cpPlainError(err)
		}
		sourceID := textOf(added, "sourceId")
		if sourceID != "file:"+appID {
			return fmt.Errorf("the Control Panel added the file under an unexpected source")
		}

		if update {
			if len(inputs) > 0 || len(ports) > 0 || cmd.Flags().Changed("public-access") {
				output.Warn("--set, --port and --public-access apply to an install; the update keeps the app's settings")
			}
			output.Info("Updating " + appID + " from the file...")
			body := map[string]interface{}{"allowSetup": appFileAllowSetup}
			if appFileAllowFolders {
				body["allowFolders"] = true
			}
			return runAppUpdate(appID, body)
		}
		output.Info("Installing " + appID + " from the file...")
		body := withInputs(map[string]interface{}{
			"appId":                     appID,
			"sourceId":                  sourceID,
			"acceptUnverifiedPublisher": true,
			"allowSetup":                appFileAllowSetup,
		}, inputs)
		if cmd.Flags().Changed("public-access") {
			body["publicAccess"] = appFilePublic
		}
		if ports != nil {
			body["ports"] = ports
		}
		return runAppInstall(appID, body)
	},
}

// setupNames lists the setup files of an upload's preview.
func setupNames(preview map[string]interface{}) []string {
	var names []string
	items, _ := preview["setups"].([]interface{})
	for _, item := range items {
		if setup, ok := item.(map[string]interface{}); ok {
			names = append(names, terminalText(textOf(setup, "name"), false))
		}
	}
	return names
}

func init() {
	appInstallFileCmd.Flags().BoolVar(&appFileTrusted, "i-trust-this-file", false, "Confirm you trust whoever made this file (required)")
	appInstallFileCmd.Flags().BoolVar(&appFileAllowSetup, "allow-setup", false, "Allow the app's setup files to run (required when it has any)")
	appInstallFileCmd.Flags().BoolVar(&appFileAllowFolders, "allow-folders", false, "Allow an update that sees or changes more of the household folders (it is refused without it)")
	appInstallFileCmd.Flags().BoolVar(&appFilePublic, "public-access", false, "Open the app to anyone who can reach its address (default: off for an app from a file)")
	appInstallFileCmd.Flags().StringArrayVar(&appFileSets, "set", nil, "A value the app asks for, name=value (repeat for each; name=- types it without echo)")
	appInstallFileCmd.Flags().StringArrayVar(&appFilePorts, "port", nil, "Choose a port's number on the box, or leave it closed: <name>=<number> or <name>=closed (repeatable)")
	appCmd.AddCommand(appInstallFileCmd)
}
