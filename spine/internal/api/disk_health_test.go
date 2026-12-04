package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
)

func TestHandleDiskHealth(t *testing.T) {
	oldLatest, oldRead, oldStore, oldNow := diskHealthLatest, diskHealthRead, diskHealthStore, diskHealthNow
	t.Cleanup(func() {
		diskHealthLatest, diskHealthRead, diskHealthStore, diskHealthNow = oldLatest, oldRead, oldStore, oldNow
	})
	server := &Server{}
	now := time.Date(2026, 12, 3, 1, 17, 0, 0, time.UTC)
	diskHealthNow = func() time.Time { return now }
	reads := 0
	diskHealthRead = func(context.Context, time.Time) (diskhealth.Report, error) {
		reads++
		return diskhealth.Report{}, errors.New("no read expected")
	}
	diskHealthStore = func(diskhealth.Report) { t.Fatal("nothing to store") }

	diskHealthLatest = func() (diskhealth.Report, bool) { return diskhealth.Report{}, false }
	response := httptest.NewRecorder()
	server.handleDiskHealth(response, httptest.NewRequest(http.MethodGet, "/api/appliance/disk", nil))
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("before the first read: %d %s", response.Code, response.Body.String())
	}

	diskHealthLatest = func() (diskhealth.Report, bool) {
		return diskhealth.Report{Schema: diskhealth.Schema, ReadAt: "2026-12-03T01:16:30Z", Level: diskhealth.LevelWarning, Pool: diskhealth.Pool{Name: "default", State: "ONLINE"}}, true
	}
	response = httptest.NewRecorder()
	server.handleDiskHealth(response, httptest.NewRequest(http.MethodGet, "/api/appliance/disk", nil))
	var got diskhealth.Report
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &got) != nil || got.Level != diskhealth.LevelWarning || got.Pool.State != "ONLINE" {
		t.Fatalf("GET: %d %s", response.Code, response.Body.String())
	}

	if reads != 0 {
		t.Fatalf("a report younger than a minute was read again")
	}

	// Older than a minute: read again and stored; a failed read leaves the last one.
	now = now.Add(time.Minute)
	if _, ok := freshDiskHealth(context.Background()); !ok || reads != 1 {
		t.Fatalf("failed read: ok %v reads %d", ok, reads)
	}
	var stored []diskhealth.Report
	diskHealthStore = func(r diskhealth.Report) { stored = append(stored, r) }
	diskHealthRead = func(_ context.Context, at time.Time) (diskhealth.Report, error) {
		return diskhealth.Report{Schema: diskhealth.Schema, ReadAt: at.Format(time.RFC3339), Level: diskhealth.LevelOK}, nil
	}
	if got, ok := freshDiskHealth(context.Background()); !ok || got.Level != diskhealth.LevelOK || len(stored) != 1 {
		t.Fatalf("fresh read: %+v stored %d", got, len(stored))
	}

	response = httptest.NewRecorder()
	server.handleDiskHealth(response, httptest.NewRequest(http.MethodPost, "/api/appliance/disk", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", response.Code)
	}
}
