package cmd

import (
	"fmt"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var containerMgmtCmd = &cobra.Command{
	Use:     "container",
	Aliases: []string{"ctr"},
	Short:   "Manage Incus containers",
}

var containerMgmtListCmd = &cobra.Command{
	Use:   "list",
	Short: "List all containers",
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		data, err := controlClient.Get("/api/apps/unified")
		if err != nil {
			return err
		}
		appsRaw, ok := data["apps"].([]interface{})
		if !ok {
			return fmt.Errorf("unexpected response format")
		}

		rows := [][]string{}
		for _, a := range appsRaw {
			app, ok := a.(map[string]interface{})
			if !ok {
				continue
			}
			appID := firstOf(app, "id")
			category := firstOf(app, "category")
			containers, ok := app["containers"].([]interface{})
			if !ok {
				continue
			}
			for _, c := range containers {
				ctr, ok := c.(map[string]interface{})
				if !ok {
					continue
				}
				name := firstOf(ctr, "name")
				status := firstOf(ctr, "status")
				ip := firstOf(ctr, "ip")
				rows = append(rows, []string{name, status, ip, category, appID})
			}
		}
		// The box's own containers that are not apps (youeye-api, youeye-drive), their state from Incus
		all := getIncusContainers()
		for _, c := range withAddresses(systemContainers(all)) {
			rows = append(rows, []string{c.Name, c.Status, c.IP, "system", "—"})
		}
		// Cross-reference with Incus to find untracked containers
		tracked := trackedContainerNames(appsRaw)
		untracked := withAddresses(untrackedContainers(tracked, all))
		for _, c := range untracked {
			rows = append(rows, []string{c.Name, c.Status, c.IP, "untracked", "—"})
		}

		output.Table([]string{"NAME", "STATUS", "IP", "CATEGORY", "APP"}, rows)

		if len(untracked) > 0 {
			output.Warn(fmt.Sprintf("%d container(s) running but not tracked by Control Panel", len(untracked)))
		}
		return nil
	},
}

func init() {
	containerMgmtCmd.AddCommand(containerMgmtListCmd)
}
