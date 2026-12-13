package cmd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/container"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/coretry"
	"github.com/youeye-platform/YouEye/spine/internal/identityhost"
	"github.com/youeye-platform/YouEye/spine/internal/ociimage"
	"github.com/youeye-platform/YouEye/spine/internal/output"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

var (
	coreTryExpect string
	coreTryUndo   bool
	coreTryKeep   bool
)

// coreCmd holds developer commands for the core parts. Hidden: nothing in it is for a box in real use.
var coreCmd = &cobra.Command{Use: "core", Hidden: true, Short: "Developer commands for the core parts (test boxes only)"}

var coreTryCmd = &cobra.Command{
	Use:   "try control|ui [<image.tar> --expect sha256:<digest>] [--keep | --undo]",
	Short: "Run the Control Panel or the dashboard from a locally built image (test boxes only)",
	Long: `Run the Control Panel (with YouEye ID, which runs the same image) or the
dashboard from an OCI image built from a branch, in place of the release's,
for a quick look on a test box between full builds.

  youeye core try control image.tar --expect sha256:<digest>
  youeye core try ui image.tar --expect sha256:<digest>

The image is loaded (refused unless it is the one --expect names), the part's
containers are made from it the way a System update makes them (the release's
container is kept, stopped, as <name>-previous), each must answer, and the
image's schema step runs. Any failure gives the kept container back (the
release's, or a try kept with --keep). Trying another image replaces the tried
one and still keeps the release's.

  --undo   put the release's image back (the kept container, at once)
  --keep   remove the kept release container (and its image); --undo then
           makes the part from the release's file again

A deploy also puts the release's image back. A System update commits a pending
try and replaces the tried part only when it changes that part: undo first.
A schema change the tried image made stays after --undo.

Refused while a System update or a recovery is unfinished. Run as root.`,
	Args: cobra.RangeArgs(1, 2),
	RunE: func(cmd *cobra.Command, args []string) error {
		if os.Geteuid() != 0 {
			return errors.New("youeye core try must run as root")
		}
		part := args[0]
		if _, err := coretry.PartOf(part); err != nil {
			return err
		}
		if coreTryUndo && coreTryKeep {
			return errors.New("--undo and --keep exclude each other")
		}
		if len(args) == 2 && coreTryUndo {
			return errors.New("--undo takes no image")
		}
		if len(args) == 1 && !coreTryUndo && !coreTryKeep {
			return errors.New("give an image file and --expect, or --undo or --keep")
		}
		if len(args) == 1 && coreTryExpect != "" {
			return errors.New("--expect goes with an image file")
		}
		if len(args) == 2 && coreTryExpect == "" {
			return errors.New("--expect sha256:<manifest digest> is required with an image (the build prints it)")
		}
		unlock, err := corepart.LockTry()
		if err != nil {
			return err
		}
		defer unlock()
		ctx, cancel := context.WithTimeout(cmd.Context(), 30*time.Minute)
		defer cancel()
		runner := coreTryRunner(GetConfig())
		switch {
		case coreTryUndo:
			tried, err := runner.Undo(ctx, part)
			if err != nil {
				return err
			}
			if !tried {
				output.Info(fmt.Sprintf("%s runs the release's image: nothing to undo", part))
				return nil
			}
			output.Success(fmt.Sprintf("%s runs the release's image again", part))
			return nil
		case len(args) == 1:
			return runner.Keep(ctx, part)
		}
		file, err := filepath.Abs(args[1])
		if err != nil {
			return err
		}
		if err := runner.Try(ctx, part, file, coreTryExpect, coreTryKeep); err != nil {
			return err
		}
		output.Success(fmt.Sprintf("%s runs %s", part, coreTryExpect))
		if !coreTryKeep {
			output.Info(fmt.Sprintf("youeye core try %s --undo puts the release's image back (so does a deploy); undo before a System update", part))
		}
		return nil
	},
}

func init() {
	coreTryCmd.Flags().StringVar(&coreTryExpect, "expect", "", "the image's manifest digest (sha256:<64 hex>), as the build printed it")
	coreTryCmd.Flags().BoolVar(&coreTryUndo, "undo", false, "put the release's image back")
	coreTryCmd.Flags().BoolVar(&coreTryKeep, "keep", false, "remove the kept release container")
	coreCmd.AddCommand(coreTryCmd)
	rootCmd.AddCommand(coreCmd)
}

// coreTryRunner is the host's: the System update's parts (their folders and YouEye ID's), the Control Panel's and the
// dashboard's waits, and the schema step through the Control Panel.
func coreTryRunner(cfg *config.Config) coretry.Runner {
	parts := corePartsRuntime(cfg)
	identity := identityhost.Native()
	cpPort, uiPort := cfg.Deployment.ControlPanel.Port, cfg.Deployment.UI.Port
	schema := coretry.SchemaClient{BaseURL: fmt.Sprintf("http://127.0.0.1:%d", cpPort), Token: container.CLIToken}
	return coretry.Runner{
		Parts: parts.Parts,
		Admit: func() (func(), error) {
			unfinished := errors.New("a System update, a recovery or an independent copy is unfinished: try again once it ended")
			release, err := systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}.AdmitOrdinary()
			if err != nil {
				// A System update that is beginning holds the locks for a moment: the same refusal.
				if errors.Is(err, systemupdate.ErrCoreLifecycleHeld) || errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
					return nil, unfinished
				}
				return nil, err
			}
			if !systemupdate.CoreSystemIdle(systemupdate.CoreStatePath, "/var/lib/youeye") {
				release()
				return nil, unfinished
			}
			return release, nil
		},
		Load: func(ctx context.Context, file, expect string) (corepart.Image, error) {
			result, err := ociimage.NewLoader().Load(ctx, file, expect)
			if err != nil {
				return corepart.Image{}, err
			}
			return corepart.Image{Fingerprint: result.Fingerprint, Digest: result.Digest}, nil
		},
		Release: func(ctx context.Context, role string) (corepart.Image, error) {
			image, _, err := container.LoadSelectedCoreImage(ctx, role)
			return image, err
		},
		Spec: parts.Spec,
		Ready: func(ctx context.Context, name string) error {
			ready, cancel := context.WithTimeout(ctx, 3*time.Minute)
			defer cancel()
			switch name {
			case corepart.Control:
				return container.WaitForControlPanel(cpPort, 3*time.Minute)
			case corepart.UI:
				return container.WaitForUI(ready, uiPort, 3*time.Minute)
			case corepart.Identity:
				return identity.Ready(ready)
			}
			return fmt.Errorf("%s is not a core part", name)
		},
		Schema: schema.Run,
		Say:    func(format string, args ...any) { util.LogSubStep(fmt.Sprintf(format, args...)) },
	}
}
