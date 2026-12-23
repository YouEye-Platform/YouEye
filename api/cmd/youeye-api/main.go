// Command youeye-api is the box's API for AI agents and scripts: /mcp, signed in with YouEye ID. It runs in its own
// container, youeye-api, made by Spine from the Control Panel's image; it holds no Incus certificate, no Spine socket
// and no Control Panel data. The first argument picks a mode (default serve), so other small services can share the
// one static binary in the image.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"

	"github.com/youeye-platform/YouEye/api/internal/drive"
)

// modes are the binary's modes, picked by the first argument.
var modes = map[string]func(ctx context.Context, args []string) error{
	"drive":   drive.Main,
	"serve":   serve,
	"version": printVersion,
}

func printVersion(context.Context, []string) error {
	fmt.Println("youeye-api", version)
	return nil
}

func main() {
	// smbd's question for a folder's free space: a program it runs with nothing but the folder (drive.PrintFree).
	if filepath.Base(os.Args[0]) == drive.FreeCommand {
		if err := drive.PrintFree(os.Args[0], os.Args[1:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, "youeye-api:", err)
			os.Exit(1)
		}
		return
	}
	args := os.Args[1:]
	mode := "serve"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		mode, args = args[0], args[1:]
	}
	run, ok := modes[mode]
	if !ok {
		names := make([]string, 0, len(modes))
		for name := range modes {
			names = append(names, name)
		}
		sort.Strings(names)
		fmt.Fprintf(os.Stderr, "youeye-api: unknown mode %q (modes: %s)\n", mode, strings.Join(names, ", "))
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, args); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, "youeye-api:", err)
		os.Exit(1)
	}
}
