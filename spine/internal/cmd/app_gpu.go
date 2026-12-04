package cmd

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// youeye gpu: the box's GPUs, and which one apps use ("No GPU" when there is none apps can use).
var gpuCmd = &cobra.Command{
	Use:   "gpu",
	Short: "Show the box's GPU, which apps use for video and machine learning",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		gpus, err := controlClient.GetArray("/api/system/gpu")
		if err != nil {
			return cpPlainError(err)
		}
		rows := hostGPURows(gpus)
		if len(rows) == 0 {
			output.Info("No GPU: apps use the processor.")
			return nil
		}
		output.Table([]string{"GPU", "VENDOR", "DRIVER", "PCI", "RENDER NODE", "APPS USE IT"}, rows)
		if !anyGPUUsed(gpus) {
			output.Info("None of these is a GPU apps can use (AMD or Intel): apps use the processor.")
		}
		return nil
	},
}

func hostGPURows(gpus []interface{}) [][]string {
	rows := [][]string{}
	for _, item := range gpus {
		gpu, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		name := textOf(gpu, "product")
		if name == "" {
			name = "-"
		}
		used := "no"
		if on, _ := gpu["used"].(bool); on {
			used = "yes"
		} else if supported, _ := gpu["supported"].(bool); !supported {
			used = "no (not supported)"
		}
		render := textOf(gpu, "render")
		if render != "" {
			render = "/dev/dri/" + render
		} else {
			render = "-"
		}
		rows = append(rows, []string{name, gpuVendorText(textOf(gpu, "vendor")), textOf(gpu, "driver"), textOf(gpu, "pci"), render, used})
	}
	return rows
}

func anyGPUUsed(gpus []interface{}) bool {
	for _, item := range gpus {
		if gpu, ok := item.(map[string]interface{}); ok {
			if used, _ := gpu["used"].(bool); used {
				return true
			}
		}
	}
	return false
}

func gpuVendorText(vendor string) string {
	switch vendor {
	case "amd":
		return "AMD"
	case "intel":
		return "Intel"
	case "nvidia":
		return "NVIDIA"
	case "":
		return "-"
	}
	return vendor
}

// youeye app gpu <app> [on|off]: whether the app uses the box's GPU, or turn it on or off (the app's settings
// switch). A change that swaps an image sets the app up again through the update, so it may take a few minutes.
var appGPUCmd = &cobra.Command{
	Use:   "gpu <app> [on|off]",
	Short: "Show or change whether an app uses the box's GPU",
	Args:  cobra.RangeArgs(1, 2),
	RunE: func(cmd *cobra.Command, args []string) error {
		path := "/api/apps/" + url.PathEscape(args[0]) + "/gpu"
		if len(args) == 1 {
			if err := requireCP(); err != nil {
				return err
			}
			data, err := controlClient.Get(path)
			if err != nil {
				return cpPlainError(err)
			}
			printAppGPU(args[0], data)
			return nil
		}
		on, err := gpuSwitchArg(args[1])
		if err != nil {
			return err
		}
		if err := requireCP(); err != nil {
			return err
		}
		output.Info(fmt.Sprintf("Turning the GPU of %s %s...", terminalText(args[0], false), args[1]))
		data, err := controlClient.PatchLong(path, map[string]interface{}{"on": on})
		if err != nil {
			return cpPlainError(err)
		}
		printAppGPU(args[0], data)
		return nil
	},
}

func gpuSwitchArg(arg string) (bool, error) {
	switch strings.ToLower(arg) {
	case "on":
		return true, nil
	case "off":
		return false, nil
	}
	return false, fmt.Errorf("say on or off, not %q", terminalText(arg, false))
}

func printAppGPU(appName string, data map[string]interface{}) {
	output.Section("GPU of " + terminalText(appName, false))
	output.StatusLine("Uses the GPU", appGPUState(data), "")
	if uses := appGPUUses(data); uses != "" {
		output.StatusLine("For", uses, "")
	}
	if active, _ := data["active"].(bool); !active {
		return
	}
	if held := appGPULowMemory(data); held != "" {
		output.StatusLine("On the processor", held, "")
	}
}

// appGPULowMemory: while the app uses the GPU, what stays on the processor because the box has less memory than the container needs to use the
// GPU ("machine learning: the box has less than 6 GB of memory"), or "".
func appGPULowMemory(data map[string]interface{}) string {
	low, _ := data["lowMemory"].(map[string]interface{})
	if low == nil {
		return ""
	}
	uses := appGPUUses(low)
	needed, _ := low["neededMiB"].(float64)
	if uses == "" || needed <= 0 {
		return ""
	}
	return fmt.Sprintf("%s: the box has less than %d GB of memory", uses, int((needed+1023)/1024))
}

func appGPUState(data map[string]interface{}) string {
	on, _ := data["on"].(bool)
	active, _ := data["active"].(bool)
	known, _ := data["known"].(bool)
	required, _ := data["required"].(bool)
	host, _ := data["host"].(map[string]interface{})
	switch {
	case active:
		state := "on, the " + gpuVendorText(textOf(host, "vendor")) + " GPU"
		if product := textOf(host, "product"); product != "" {
			state += " (" + product + ")"
		}
		if required {
			state += "; the app needs it"
		}
		return state
	case !known:
		return "unknown: the box could not tell whether it has a GPU"
	case on:
		return "on, but the box has no GPU: the app uses the processor until it has one"
	case host == nil:
		return "off: the box has no GPU"
	}
	return "off: the app uses the processor"
}

func appGPUUses(data map[string]interface{}) string {
	list, _ := data["use"].([]interface{})
	uses := []string{}
	for _, item := range list {
		switch item {
		case "video":
			uses = append(uses, "video")
		case "compute":
			uses = append(uses, "machine learning")
		}
	}
	return strings.Join(uses, ", ")
}
