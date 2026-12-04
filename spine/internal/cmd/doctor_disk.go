package cmd

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// doctorDiskHealth reads the pool and its disks afresh (tests replace it).
var doctorDiskHealth = func() (diskhealth.Report, error) {
	if !storage.ZpoolExists(diskCarePool) {
		return diskhealth.Report{}, fmt.Errorf("pool %s is not imported", diskCarePool)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	report, _, err := diskhealth.LiveHost().ReadPool(ctx, diskCarePool, time.Now())
	return report, err
}

func doctorLevelStatus(level string) doctorStatus {
	switch level {
	case diskhealth.LevelOK:
		return doctorOK
	case diskhealth.LevelWarning:
		return doctorWarn
	}
	return doctorFail
}

func doctorReasons(reasons []diskhealth.Reason) string {
	var lines []string
	for _, r := range reasons {
		lines = append(lines, r.Level+": "+r.Text)
	}
	return strings.Join(lines, "\n")
}

// doctorDiskChecks: the pool's state and errors, its last scrub and TRIM, and each disk's health.
func doctorDiskChecks() []doctorCheck {
	report, err := doctorDiskHealth()
	if err != nil {
		return []doctorCheck{{Section: "disk", Name: "pool", Status: doctorUnknown, Summary: "the pool's health could not be read", Detail: err.Error()}}
	}
	p := report.Pool
	scrub := "never scrubbed"
	switch p.Scrub.State {
	case "finished":
		scrub = "last scrub " + p.Scrub.FinishedAt
	case "running", "paused", "cancelled":
		scrub = "scrub " + p.Scrub.State
	}
	trim := "never trimmed"
	switch p.Trim.State {
	case "complete":
		trim = "last TRIM " + p.Trim.CompletedAt
	case "unsupported":
		trim = "TRIM not supported"
	case "running", "paused", "cancelled":
		trim = "TRIM " + p.Trim.State
	}
	checks := []doctorCheck{{
		Section: "disk", Name: "pool", Status: doctorLevelStatus(p.Level),
		Summary: fmt.Sprintf("pool %s is %s; %s; %s", p.Name, p.State, scrub, trim), Detail: doctorReasons(p.Reasons),
	}}
	for _, d := range report.Disks {
		check := doctorCheck{Section: "disk", Name: "disk " + d.Name}
		if !d.Readable {
			check.Status, check.Summary, check.Detail = doctorOK, "health not readable on this disk ("+d.NotReadable+")", d.NotReadableDetail
			checks = append(checks, check)
			continue
		}
		var facts []string
		if d.PercentUsed != nil {
			facts = append(facts, fmt.Sprintf("wear %d%%", *d.PercentUsed))
		}
		if d.TemperatureC != nil {
			facts = append(facts, fmt.Sprintf("%d °C", *d.TemperatureC))
		}
		if d.SmartStatus != "" {
			facts = append(facts, "SMART "+d.SmartStatus)
		}
		check.Status, check.Summary, check.Detail = doctorLevelStatus(d.Level), fmt.Sprintf("%s %s: %s", d.Model, d.Level, strings.Join(facts, ", ")), doctorReasons(d.Reasons)
		checks = append(checks, check)
	}
	return checks
}

// supportDiskHealth is the disk health report without the disks' serial numbers.
func supportDiskHealth(context.Context) ([]byte, error) {
	report, err := doctorDiskHealth()
	if err != nil {
		return supportJSON(map[string]any{"error": err.Error()})
	}
	for i := range report.Disks {
		report.Disks[i].Serial = ""
	}
	return supportJSON(report)
}
