package cmd

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// youeye app usb [<app>]: the box's USB devices, or what an app asks for and was given. Changing them is
// the app's settings page (it restarts the app when the home network switch changes).
var appUSBCmd = &cobra.Command{
	Use:   "usb [<app>]",
	Short: "List the box's USB devices, or an app's USB devices and home network",
	Args:  cobra.MaximumNArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		if len(args) == 0 {
			data, err := controlClient.Get("/api/system/usb")
			if err != nil {
				return err
			}
			printHostUSB(data)
			return nil
		}
		data, err := controlClient.Get("/api/apps/" + url.PathEscape(args[0]) + "/devices")
		if err != nil {
			return err
		}
		printAppDevices(args[0], data)
		return nil
	},
}

func printHostUSB(data map[string]interface{}) {
	devices, _ := data["devices"].([]interface{})
	rows := hostUSBRows(devices)
	if message := textOf(data, "error"); message != "" {
		output.Warn(message)
	}
	if len(rows) == 0 {
		output.Info("No USB devices are plugged into the box.")
	} else {
		output.Table([]string{"DEVICE", "ID", "SERIAL PORTS"}, rows)
	}
	if network, ok := data["homeNetwork"].(map[string]interface{}); ok {
		fmt.Println()
		if textOf(network, "kind") == "wired" {
			output.Info("Apps can join the home network (the box is wired).")
		} else {
			output.Warn(textOf(network, "detail"))
		}
	}
}

func hostUSBRows(devices []interface{}) [][]string {
	rows := [][]string{}
	for _, item := range devices {
		device, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		ports := []string{}
		if list, ok := device["serialPorts"].([]interface{}); ok {
			for _, port := range list {
				if text, ok := port.(string); ok {
					ports = append(ports, terminalText(text, false))
				}
			}
		}
		portText := "-"
		if len(ports) > 0 {
			portText = strings.Join(ports, ", ")
		}
		rows = append(rows, []string{textOf(device, "label"), textOf(device, "vendorId") + ":" + textOf(device, "productId"), portText})
	}
	return rows
}

func printAppDevices(appName string, data map[string]interface{}) {
	output.Section("Devices of " + terminalText(appName, false))
	if lan, ok := data["lan"].(map[string]interface{}); ok {
		state := "off"
		if on, _ := lan["enabled"].(bool); on {
			state = "on"
			if address := textOf(lan, "address"); address != "" {
				state += ", address " + address
			}
		}
		if refused, _ := lan["refused"].(bool); refused {
			state = "not allowed: the app has no sign-in of its own"
		}
		output.StatusLine("Home network", state, "")
	}
	slots, _ := data["usb"].([]interface{})
	rows := appUSBRows(slots)
	if len(rows) > 0 {
		output.Table([]string{"USB DEVICE", "GIVEN", "PLUGGED IN"}, rows)
	} else if _, ok := data["lan"].(map[string]interface{}); !ok {
		output.Info("This app takes no USB devices and does not join the home network.")
	}
	if missing, ok := data["missing"].([]interface{}); ok && len(missing) > 0 {
		output.Warn(fmt.Sprintf("%d of its USB devices are not plugged in: it runs without them until they are.", len(missing)))
	}
}

func appUSBRows(slots []interface{}) [][]string {
	rows := [][]string{}
	for _, item := range slots {
		slot, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		given, plugged := "-", "-"
		if assigned, ok := slot["assigned"].(map[string]interface{}); ok {
			given = textOf(assigned, "product")
			if given == "" {
				given = textOf(assigned, "vendorid") + ":" + textOf(assigned, "productid")
			}
			plugged = "no"
			if present, _ := assigned["present"].(bool); present {
				plugged = "yes"
			}
		}
		rows = append(rows, []string{textOf(slot, "label"), given, plugged})
	}
	return rows
}
