package cmd

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
)

func TestDoctorDiskChecks(t *testing.T) {
	old := doctorDiskHealth
	t.Cleanup(func() { doctorDiskHealth = old })
	wear := int64(92)
	doctorDiskHealth = func() (diskhealth.Report, error) {
		return diskhealth.Report{
			Level: diskhealth.LevelWarning,
			Pool:  diskhealth.Pool{Name: "default", State: "ONLINE", Level: diskhealth.LevelOK, Scrub: diskhealth.Scrub{State: "finished", FinishedAt: "2026-12-03T00:56:04Z"}, Trim: diskhealth.Trim{State: "unsupported"}},
			Disks: []diskhealth.Disk{
				{Name: "nvme0n1", Model: "Example NVMe", Readable: true, Serial: "EXAMPLE0001", Level: diskhealth.LevelWarning, PercentUsed: &wear,
					Reasons: []diskhealth.Reason{{Code: "wear_high", Level: diskhealth.LevelWarning, Text: "the drive has used 92% of its rated life"}}},
				{Name: "sda", NotReadable: "pass-through-refused", Level: diskhealth.LevelOK},
			},
		}, nil
	}
	report := runDoctor("disk")
	if len(report.Checks) != 3 || report.Failures != 0 || report.Warnings != 1 {
		t.Fatalf("report %+v", report)
	}
	pool, nvme, sda := report.Checks[0], report.Checks[1], report.Checks[2]
	if pool.Status != doctorOK || !strings.Contains(pool.Summary, "last scrub 2026-12-03T00:56:04Z") || !strings.Contains(pool.Summary, "TRIM not supported") {
		t.Fatalf("pool %+v", pool)
	}
	if nvme.Status != doctorWarn || !strings.Contains(nvme.Summary, "wear 92%") || !strings.Contains(nvme.Detail, "92%") {
		t.Fatalf("nvme %+v", nvme)
	}
	if sda.Status != doctorOK || !strings.Contains(sda.Summary, "not readable") {
		t.Fatalf("sda %+v", sda)
	}
	data, err := supportDiskHealth(context.Background())
	if err != nil || strings.Contains(string(data), "EXAMPLE0001") || !strings.Contains(string(data), "nvme0n1") {
		t.Fatalf("support report %s %v", data, err)
	}

	doctorDiskHealth = func() (diskhealth.Report, error) {
		return diskhealth.Report{}, errors.New("pool default is not imported")
	}
	report = runDoctor("disk")
	if len(report.Checks) != 1 || report.Checks[0].Status != doctorUnknown {
		t.Fatalf("no pool: %+v", report)
	}
}
