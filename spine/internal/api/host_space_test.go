package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/hostspace"
)

func TestHandleHostSpace(t *testing.T) {
	old := hostSpaceRead
	t.Cleanup(func() { hostSpaceRead = old })
	hostSpaceRead = func(_ context.Context, now time.Time) hostspace.Report {
		return hostspace.Report{Schema: hostspace.Schema, ReadAt: now.UTC().Format(time.RFC3339), Areas: []hostspace.Area{
			{Name: hostspace.AreaState, Path: "/var/lib/youeye-state", TotalBytes: 100, UsedBytes: 90, FreeBytes: 10, AvailableBytes: 5},
			{Name: hostspace.AreaSystem, Path: "/", TotalBytes: 60, UsedBytes: 40, FreeBytes: 20, AvailableBytes: 17},
			{Name: hostspace.AreaData, Path: "default", Error: "zfs list default: exit status 1"},
		}}
	}
	server := &Server{}
	response := httptest.NewRecorder()
	server.handleHostSpace(response, httptest.NewRequest(http.MethodGet, "/api/appliance/space", nil))
	var got hostspace.Report
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &got) != nil || got.Schema != hostspace.Schema || len(got.Areas) != 3 {
		t.Fatalf("GET: %d %s", response.Code, response.Body.String())
	}
	if state, ok := got.Find(hostspace.AreaState); !ok || state.FreeBytes != 10 {
		t.Fatalf("state: %+v", got.Areas)
	}
	if _, ok := got.Find(hostspace.AreaData); ok || got.Areas[2].Error == "" {
		t.Fatalf("data: %+v", got.Areas[2])
	}

	response = httptest.NewRecorder()
	server.handleHostSpace(response, httptest.NewRequest(http.MethodPost, "/api/appliance/space", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", response.Code)
	}
}

// The overview's disk is the Data pool when Spine can read it, not the read-only System image at /.
func TestMetricsDiskIsTheDataPool(t *testing.T) {
	old := hostSpaceRead
	t.Cleanup(func() { hostSpaceRead = old })
	hostSpaceRead = func(context.Context, time.Time) hostspace.Report {
		return hostspace.Report{Schema: hostspace.Schema, Areas: []hostspace.Area{
			{Name: hostspace.AreaData, Path: "default", TotalBytes: 930 << 30, UsedBytes: 12<<30 - 5, FreeBytes: 918<<30 + 5, AvailableBytes: 918<<30 + 5},
		}}
	}
	server := &Server{}
	response := httptest.NewRecorder()
	server.handleMetrics(response, httptest.NewRequest(http.MethodGet, "/api/metrics", nil))
	var got struct {
		Disk struct {
			TotalGB int `json:"total_gb"`
			UsedGB  int `json:"used_gb"`
			FreeGB  int `json:"free_gb"`
		} `json:"disk"`
	}
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &got) != nil {
		t.Fatalf("GET: %d %s", response.Code, response.Body.String())
	}
	if got.Disk.TotalGB != 930 || got.Disk.UsedGB != 12 || got.Disk.FreeGB != 919 { // rounded up, as df -BG
		t.Fatalf("disk: %+v", got.Disk)
	}
}
