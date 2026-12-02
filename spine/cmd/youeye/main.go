package main

import (
	"fmt"
	"log/slog"
	"os"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/cmd"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/spineselect"
)

func main() {
	// On an appliance the baked binary is the seed and launcher: ordinary
	// commands continue in the Spine selected for the booted slot.
	spineselect.MaybeDelegate(appliance.ManifestPath, appliance.SystemSlotFromKernelCommandLine)
	if err := cmd.Execute(); err != nil {
		code := 1
		if exitErr, ok := err.(interface{ ExitCode() int }); ok {
			code = exitErr.ExitCode()
		}
		if err.Error() != "" {
			// Under the journal the line is an error (<3>) and names the operation the command ran.
			op := ""
			prefix := logging.PrefixFor(os.Stderr, slog.LevelError)
			if id := logging.ProcessOp(); id != "" && prefix != "" {
				op = " op=" + id
			}
			fmt.Fprintf(os.Stderr, "%sError: %v%s\n", prefix, err, op)
		}
		os.Exit(code)
	}
}
