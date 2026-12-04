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

var sharedFoldersCmd = &cobra.Command{
	Use:   "shared-folders",
	Short: "List shared folders and what uses them",
	Long: `List the shared folders on this server: folders several apps use, such as the household's media.
Removing an app never deletes one. Each is shown with its size, the installed apps that use it, and the
removed apps whose kept data still counts it. Delete one no app uses with 'youeye shared-folders delete'.`,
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
				orDash(strings.Join(folder.keptBy, ", "))})
		}
		output.Table([]string{"NAME", "SIZE", "USED BY", "KEPT DATA OF"}, rows)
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

type sharedFolderRow struct {
	name      string
	sizeBytes float64
	sizeKnown bool
	apps      []string
	keptBy    []string
}

func (row sharedFolderRow) size() string {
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
		rows = append(rows, sharedFolderRow{name: firstOf(folder, "name"), sizeBytes: size, sizeKnown: known,
			apps: stringsOf(folder["apps"]), keptBy: stringsOf(folder["keptBy"])})
	}
	return rows, nil
}

func init() {
	sharedFoldersDeleteCmd.Flags().BoolVarP(&sharedFoldersDeleteYes, "yes", "y", false, "delete without asking")
	sharedFoldersCmd.AddCommand(sharedFoldersDeleteCmd)
}
