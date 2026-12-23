package cmd

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// sharedFoldersInput is where `shared-folders delete` reads its confirmation; a test replaces it.
var sharedFoldersInput io.Reader = os.Stdin
var sharedFoldersDeleteYes bool
var sharedFoldersAccessRemove bool

var sharedFoldersCmd = &cobra.Command{
	Use:   "shared-folders",
	Short: "List shared folders and what uses them",
	Long: `List the shared folders on this server: folders several apps use, such as the household's media.
Removing an app never deletes one. Each is shown with its size, the installed apps that use it, and the
removed apps whose kept data still counts it, and its household access: whether every app that uses it can
change all its files yet ('youeye shared-folders access'). Delete one no app uses with 'youeye shared-folders delete'.`,
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		folders, err := listSharedFoldersFromCP()
		if err != nil {
			return err
		}
		if len(folders) == 0 {
			output.Success("No shared folders")
			return nil
		}
		rows := [][]string{}
		for _, folder := range folders {
			rows = append(rows, []string{folder.name, folder.size(), orDash(strings.Join(folder.apps, ", ")),
				orDash(strings.Join(folder.keptBy, ", ")), shortened(householdAccessText(folder.access), 60)})
		}
		output.Table([]string{"NAME", "SIZE", "USED BY", "KEPT DATA OF", "HOUSEHOLD ACCESS"}, rows)
		return nil
	},
}

var sharedFoldersDeleteCmd = &cobra.Command{
	Use:   "delete <name>",
	Short: "Delete a shared folder no app uses, with all its files",
	Long: `Delete a shared folder and all its files. Refused while an app uses it, while the kept data of a
removed app counts it, or while an install runs. This cannot be undone. Asks first unless --yes is given.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		name := strings.TrimSpace(args[0])
		folders, err := listSharedFoldersFromCP()
		if err != nil {
			return err
		}
		var folder *sharedFolderRow
		for index := range folders {
			if folders[index].name == name {
				folder = &folders[index]
			}
		}
		if folder == nil {
			return fmt.Errorf("shared folder %s was not found", name)
		}
		if !sharedFoldersDeleteYes {
			fmt.Printf("Delete the shared folder %s (%s) with all its files? This cannot be undone. [y/N]: ", name, folder.size())
			response, _ := bufio.NewReader(sharedFoldersInput).ReadString('\n')
			response = strings.TrimSpace(strings.ToLower(response))
			if response != "y" && response != "yes" {
				fmt.Println("Nothing was deleted.")
				return nil
			}
		}
		if _, err := controlClient.PostLong("/api/shared-folders", map[string]interface{}{
			"action": "delete", "name": name, "confirm": true,
		}); err != nil {
			return err
		}
		output.Success(fmt.Sprintf("Deleted the shared folder %s", name))
		return nil
	},
}

var sharedFoldersAccessCmd = &cobra.Command{
	Use:   "access <name>",
	Short: "Give every app that uses a shared folder access to all its files again, or take that off",
	Long: `Household access lets every app that uses a shared folder change all its files: each file and folder in it
can be read and written by the household group (1000), and new files inherit that, whichever app wrote them. YouEye
gives it once to every shared folder (again after a shared folder restore), so this is rarely needed: it walks every
file again now (for files an app set its own permissions on since). With --remove it is taken off and stays off:
each file gets back its own permissions from before, and nothing gives it again until this command is run without
--remove.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		name := strings.TrimSpace(args[0])
		data, err := controlClient.PostLong("/api/shared-folders", map[string]interface{}{
			"action": "access", "name": name, "remove": sharedFoldersAccessRemove,
		})
		if err != nil {
			return err
		}
		items, _ := data["access"].([]interface{})
		for _, item := range items {
			entry, _ := item.(map[string]interface{})
			access, _ := entry["householdAccess"].(map[string]interface{})
			output.Success(fmt.Sprintf("Household access of %s: %s", name, householdAccessText(access)))
		}
		return nil
	},
}

type sharedFolderRow struct {
	name      string
	sizeBytes float64
	sizeKnown bool
	apps      []string
	keptBy    []string
	// access is the folder's householdAccess as the Control Panel lists it (nil from an older one).
	access map[string]interface{}
	// away: its storage isn't connected, so its size and access are not known.
	away bool
}

// householdAccessText is a folder's household access in words.
func householdAccessText(access map[string]interface{}) string {
	files, _ := access["files"].(float64)
	reason, _ := access["error"].(string)
	switch access["state"] {
	case "ready":
		return "ready"
	case "running":
		return fmt.Sprintf("being set up (%d files so far)", int64(files))
	case "removing":
		return fmt.Sprintf("being taken off (%d files so far)", int64(files))
	case "pending":
		return "set up within the hour"
	case "remove-pending":
		return "taken off within the hour"
	case "waiting":
		return "waiting for an app that uses it to run"
	case "failed":
		return "failed: " + orDash(reason)
	case "off":
		return "off"
	case "unavailable":
		return "after the next YouEye update"
	}
	return "-"
}

func shortened(text string, limit int) string {
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit-1]) + "…"
	}
	return text
}

func (row sharedFolderRow) size() string {
	if row.away {
		return "not connected"
	}
	if !row.sizeKnown {
		return "size unknown"
	}
	if row.sizeBytes >= 1<<30 {
		return fmt.Sprintf("%.1f GB", row.sizeBytes/(1<<30))
	}
	return humanBytes(int64(row.sizeBytes))
}

func stringsOf(value interface{}) []string {
	items, _ := value.([]interface{})
	values := []string{}
	for _, item := range items {
		if text, ok := item.(string); ok {
			values = append(values, text)
		}
	}
	return values
}

func orDash(value string) string {
	if value == "" {
		return "-"
	}
	return value
}

func listSharedFoldersFromCP() ([]sharedFolderRow, error) {
	data, err := controlClient.Get("/api/shared-folders")
	if err != nil {
		return nil, err
	}
	raw, ok := data["folders"].([]interface{})
	if !ok {
		return nil, fmt.Errorf("unexpected response format")
	}
	rows := []sharedFolderRow{}
	for _, item := range raw {
		folder, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		size, known := folder["sizeBytes"].(float64)
		access, _ := folder["householdAccess"].(map[string]interface{})
		available, told := folder["available"].(bool)
		rows = append(rows, sharedFolderRow{name: firstOf(folder, "name"), sizeBytes: size, sizeKnown: known,
			away: told && !available, apps: stringsOf(folder["apps"]), keptBy: stringsOf(folder["keptBy"]), access: access})
	}
	return rows, nil
}

func init() {
	sharedFoldersDeleteCmd.Flags().BoolVarP(&sharedFoldersDeleteYes, "yes", "y", false, "delete without asking")
	sharedFoldersCmd.AddCommand(sharedFoldersDeleteCmd)
	sharedFoldersAccessCmd.Flags().BoolVar(&sharedFoldersAccessRemove, "remove", false,
		"take household access off and keep it off (each file gets back its own permissions)")
	sharedFoldersCmd.AddCommand(sharedFoldersAccessCmd)
}
