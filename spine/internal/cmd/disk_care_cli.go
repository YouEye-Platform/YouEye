package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

var (
	storageCareNow    bool
	storageCareJSON   bool
	storageHealthJSON bool
)

var storageCareCmd = &cobra.Command{
	Use:   "care",
	Short: "Show whether the pool's scrub and TRIM are due, and why",
	Long: `Show the pool's disk care: Spine scrubs the pool every 30 days and trims it every 7, between 01:00 and
06:00 box time, one at a time, never during a System update.

--now starts what is due at once, outside the night window, and waits for it to finish (Ctrl-C stops the waiting,
not the scrub or TRIM).`,
	Args: cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		return runStorageCare(ctx, cmd.OutOrStdout(), storageCareNow, storageCareJSON, liveDiskCareDeps())
	},
}

var storageHealthCmd = &cobra.Command{
	Use:   "health",
	Short: "Read the pool's and the disks' health now",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		report, _, err := diskhealth.LiveHost().ReadPool(context.Background(), diskCarePool, time.Now())
		if storageHealthJSON {
			if encodeErr := writeIndentedJSON(cmd.OutOrStdout(), report); encodeErr != nil {
				return encodeErr
			}
			return err
		}
		if err != nil {
			return err
		}
		printDiskHealth(cmd.OutOrStdout(), report)
		return nil
	},
}

func init() {
	storageCareCmd.Flags().BoolVar(&storageCareNow, "now", false, "start what is due now, outside the night window, and wait for it")
	storageCareCmd.Flags().BoolVar(&storageCareJSON, "json", false, "print JSON")
	storageHealthCmd.Flags().BoolVar(&storageHealthJSON, "json", false, "print JSON")
	storageCmd.AddCommand(storageCareCmd, storageHealthCmd)
}

func writeIndentedJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func runStorageCare(ctx context.Context, w io.Writer, now, asJSON bool, deps diskCareDeps) error {
	if !deps.marked() {
		return fmt.Errorf("pool %s is not imported on this machine", diskCarePool)
	}
	read := func() (diskCarePlan, error) {
		status, err := deps.poolStatus(ctx)
		if err != nil {
			return diskCarePlan{}, err
		}
		return planDiskCare(status, deps.now(), deps.location(), deps.guards()), nil
	}
	plan, err := read()
	if err != nil {
		return err
	}
	if !now {
		if asJSON {
			if deps.reserve != nil {
				plan.Reserve = deps.reserve(ctx)
			}
			return writeIndentedJSON(w, plan)
		}
		printDiskCarePlan(w, plan)
		return nil
	}
	started := []string{}
	for {
		switch {
		case plan.Running != "":
			if !asJSON {
				fmt.Fprintf(w, "Waiting for the %s to finish…\n", plan.Running)
			}
			select {
			case <-ctx.Done():
				return fmt.Errorf("stopped waiting; the %s goes on", plan.Running)
			case <-time.After(diskCareNowPoll):
			}
		case plan.Next == "":
			if asJSON {
				return writeIndentedJSON(w, map[string]any{"started": started, "plan": plan})
			}
			if len(started) == 0 {
				fmt.Fprintln(w, "Nothing is due.")
			} else {
				fmt.Fprintln(w, "Done: nothing else is due.")
			}
			printDiskCarePlan(w, plan)
			return nil
		case plan.Held != "" && plan.Held != diskCareHeldWindow:
			if asJSON {
				_ = writeIndentedJSON(w, map[string]any{"started": started, "plan": plan})
			}
			return fmt.Errorf("the %s is due but can't start: %s", plan.Next, diskCareHeldText(plan))
		default:
			if err := deps.start(ctx, plan.Next); err != nil {
				return err
			}
			// No log line here: stdout is the answer (JSON with --json). The API service's hourly check logs when it
			// finished.
			if !asJSON {
				fmt.Fprintf(w, "Started the %s (%s).\n", diskCareName(plan.Next), diskCareWhy(plan, plan.Next))
			}
			started = append(started, plan.Next)
			if len(started) > 4 {
				return fmt.Errorf("the %s was started again and is still due: see zpool status %s", plan.Next, diskCarePool)
			}
			// zpool reports the new scan or TRIM at once; give it a moment all the same.
			time.Sleep(diskCareNowSettle)
		}
		if plan, err = read(); err != nil {
			return err
		}
	}
}

func diskCareHeldText(plan diskCarePlan) string {
	switch plan.Held {
	case diskCareHeldNotInstalled:
		return "this is not an installed YouEye appliance (" + plan.HeldDetail + ")"
	case diskCareHeldRunning:
		return "the " + plan.Running + " is running"
	case diskCareHeldSystemUpdate:
		return plan.HeldDetail
	case diskCareHeldWindow:
		return "outside the night window (" + plan.Window + ")"
	}
	return plan.Held
}

func diskCareTaskText(task storage.CareTask) string {
	date := func(t time.Time) string { return t.UTC().Format("2006-01-02 15:04 UTC") }
	switch task.Reason {
	case "never":
		return "due: never done on this pool"
	case "overdue":
		return "due: the last one finished " + date(task.Last)
	case "paused":
		return "due: paused, it will be resumed"
	case "cancelled":
		return "due: the last one was cancelled"
	case "recent":
		return "not due: the last one finished " + date(task.Last) + ", next after " + date(task.NextDue)
	case "running":
		return "running"
	case "other-scan":
		return "waiting: a resilver is running"
	case "unsupported":
		return "not done: a disk of the pool does not support TRIM"
	case "no-disks":
		return "not done: the pool lists no disks"
	}
	return task.Reason
}

func printDiskCarePlan(w io.Writer, plan diskCarePlan) {
	fmt.Fprintf(w, "Pool %s: %s\n", plan.Pool, plan.State)
	fmt.Fprintf(w, "  Scrub (monthly): %s\n", diskCareTaskText(plan.Scrub))
	fmt.Fprintf(w, "  TRIM (weekly):   %s\n", diskCareTaskText(plan.Trim))
	fmt.Fprintf(w, "  Night window:    %s", plan.Window)
	if plan.InWindow {
		fmt.Fprintln(w, " (now)")
	} else {
		fmt.Fprintf(w, " (next from %s)\n", plan.NextWindow)
	}
	switch {
	case plan.Next == "":
	case plan.Held == "":
		fmt.Fprintf(w, "  Next: the %s, at Spine's next hourly check (youeye storage care --now starts it now)\n", diskCareName(plan.Next))
	case plan.Held == diskCareHeldWindow:
		fmt.Fprintf(w, "  Next: the %s, in the night window (youeye storage care --now starts it now)\n", diskCareName(plan.Next))
	default:
		fmt.Fprintf(w, "  Next: the %s, held: %s\n", diskCareName(plan.Next), diskCareHeldText(plan))
	}
}

func printDiskHealth(w io.Writer, r diskhealth.Report) {
	gib := func(b uint64) string { return fmt.Sprintf("%.0f GB", float64(b)/1e9) }
	fmt.Fprintf(w, "Disk health: %s (read %s)\n", r.Level, r.ReadAt)
	p := r.Pool
	fmt.Fprintf(w, "Pool %s: %s, level %s\n", p.Name, p.State, p.Level)
	fmt.Fprintf(w, "  Errors: %d read, %d write, %d checksum, %d permanent\n", p.ReadErrors, p.WriteErrors, p.ChecksumErrors, p.DataErrors)
	scrub := p.Scrub.State
	if p.Scrub.FinishedAt != "" {
		scrub += fmt.Sprintf(" %s, %d bytes repaired, %d errors", p.Scrub.FinishedAt, p.Scrub.RepairedBytes, p.Scrub.Errors)
	}
	fmt.Fprintf(w, "  Last scrub: %s\n", scrub)
	trim := p.Trim.State
	if p.Trim.CompletedAt != "" {
		trim += " " + p.Trim.CompletedAt
	}
	fmt.Fprintf(w, "  Last TRIM: %s\n", trim)
	for _, reason := range p.Reasons {
		fmt.Fprintf(w, "  %s: %s\n", reason.Level, reason.Text)
	}
	for _, d := range r.Disks {
		fmt.Fprintf(w, "Disk %s (%s, %s, %s): ", d.Name, d.Kind, strings.TrimSpace(d.Model), gib(d.SizeBytes))
		if !d.Readable {
			fmt.Fprintf(w, "health not readable on this disk (%s)\n", d.NotReadable)
			continue
		}
		fmt.Fprintf(w, "level %s\n", d.Level)
		var facts []string
		if d.PercentUsed != nil {
			facts = append(facts, fmt.Sprintf("wear %d%%", *d.PercentUsed))
		}
		if d.TemperatureC != nil {
			facts = append(facts, fmt.Sprintf("%d °C", *d.TemperatureC))
		}
		if d.PowerOnHours != nil {
			facts = append(facts, fmt.Sprintf("%d hours powered on", *d.PowerOnHours))
		}
		if d.MediaErrors != nil {
			facts = append(facts, fmt.Sprintf("%d media errors", *d.MediaErrors))
		}
		if d.PendingSectors != nil {
			facts = append(facts, fmt.Sprintf("%d unreadable sectors", *d.PendingSectors))
		}
		if len(facts) > 0 {
			fmt.Fprintf(w, "  %s\n", strings.Join(facts, ", "))
		}
		for _, reason := range d.Reasons {
			fmt.Fprintf(w, "  %s: %s\n", reason.Level, reason.Text)
		}
	}
	if r.Error != "" {
		fmt.Fprintf(w, "Error: %s\n", r.Error)
	}
}
