package cmd

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sort"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

var (
	supportReportOutput  string
	supportReportPreview bool
)

var supportCmd = &cobra.Command{
	Use:   "support",
	Short: "Diagnostics for YouEye support",
}

var supportReportCmd = &cobra.Command{
	Use:   "report",
	Short: "Build a diagnostics report to send to YouEye (never sent automatically)",
	Long: `Build a diagnostics report: a .tar.gz of versions, update and install records, boot steps,
disk, Incus and network state, health checks, and warnings and errors from the system's logs.
Personal data and secrets are removed before anything is written (see redaction.json in the
report). Nothing is sent anywhere: you choose whether to send the file.

  youeye support report                  write youeye-report-<time>.tar.gz here
  youeye support report -o FILE          write FILE ("-" for standard output)
  youeye support report --preview        show what the report holds, write nothing

Works when the Control Panel is down. At most 20 MB.`,
	Args: cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
		defer cancel()
		status := os.Stderr
		fmt.Fprintln(status, "Building the diagnostics report…")
		rep, err := buildSupportReport(ctx, "cli")
		if err != nil {
			return err
		}
		if supportReportPreview {
			printSupportPreview(os.Stdout, rep.Preview(4<<10))
			return nil
		}
		out := supportReportOutput
		if out == "" {
			out = "youeye-report-" + time.Now().UTC().Format("20060102-150405") + ".tar.gz"
		}
		var w io.Writer = os.Stdout
		var file *os.File
		if out != "-" {
			file, err = os.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
			if err != nil {
				return err
			}
			w = file
		}
		if err := rep.WriteTarGz(w); err != nil {
			if file != nil {
				file.Close()
				os.Remove(out)
			}
			return err
		}
		if file != nil {
			if err := file.Close(); err != nil {
				return err
			}
			info, _ := os.Stat(out)
			printSupportSummary(status, rep)
			fmt.Fprintf(status, "Wrote %s (%s). Nothing was sent; send this file to YouEye support if you choose to.\n", out, humanBytes(info.Size()))
		} else {
			printSupportSummary(status, rep)
		}
		return nil
	},
}

func init() {
	supportReportCmd.Flags().StringVarP(&supportReportOutput, "output", "o", "", `file to write ("-" for standard output)`)
	supportReportCmd.Flags().BoolVar(&supportReportPreview, "preview", false, "print the start of every file, write nothing")
	supportCmd.AddCommand(supportReportCmd)
	rootCmd.AddCommand(supportCmd)
}

func printSupportSummary(w io.Writer, rep *supportreport.Report) {
	fmt.Fprintf(w, "%d files, %s before compression, built in %.1f s:\n", len(rep.Manifest.Files), humanBytes(rep.Manifest.TotalBytes), float64(rep.Manifest.DurationMS)/1000)
	for _, f := range rep.Manifest.Files {
		note := ""
		if f.Truncated {
			note = " (cut to fit)"
		}
		if f.Error != "" {
			note += " [" + f.Error + "]"
		}
		fmt.Fprintf(w, "  %-30s %9s  %s%s\n", f.Path, humanBytes(f.Bytes), f.Title, note)
	}
	var removed []string
	for k, v := range rep.Redaction.Replaced {
		removed = append(removed, fmt.Sprintf("%s %d", k, v))
	}
	sort.Strings(removed)
	if len(removed) > 0 {
		fmt.Fprintf(w, "Removed or hashed: %s\n", strings.Join(removed, ", "))
	}
}

func printSupportPreview(w io.Writer, p supportreport.Preview) {
	fmt.Fprintln(w, "What this report removes:")
	for _, rule := range p.Redaction.Rules {
		fmt.Fprintf(w, "  - %s\n", rule)
	}
	fmt.Fprintln(w)
	for _, f := range p.Files {
		fmt.Fprintf(w, "===== %s (%s) — %s\n", f.Path, humanBytes(f.Bytes), f.Title)
		fmt.Fprint(w, f.Preview)
		if !strings.HasSuffix(f.Preview, "\n") {
			fmt.Fprintln(w)
		}
		if f.PreviewTruncated {
			fmt.Fprintln(w, "[… more in the file]")
		}
		fmt.Fprintln(w)
	}
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d B", n)
}
