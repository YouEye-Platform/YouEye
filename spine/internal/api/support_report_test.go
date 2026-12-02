package api

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

func supportTestServer(t *testing.T, build SupportReportBuilder) *Server {
	t.Helper()
	s := &Server{mux: http.NewServeMux()}
	s.supportReport.dir = filepath.Join(t.TempDir(), "support-report")
	s.SetSupportReport(build)
	s.mux.HandleFunc("/api/support/report", s.handleSupportReport)
	s.mux.HandleFunc("/api/support/report/", s.handleSupportReportFile)
	return s
}

func fakeReport(ctx context.Context) (*supportreport.Report, error) {
	return supportreport.Build(ctx, []supportreport.Section{{
		Path: "logs/x.txt", Title: "x", Kind: supportreport.KindText,
		Collect: func(context.Context) ([]byte, error) { return []byte("hello from 192.168.1.9\n"), nil },
	}}, supportreport.Options{Generator: "api"})
}

func TestSupportReportBuildPreviewThenDownload(t *testing.T) {
	s := supportTestServer(t, fakeReport)
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/support/report", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST = %d %s", rec.Code, rec.Body)
	}
	var built struct {
		ID       string                `json:"id"`
		Size     int64                 `json:"size_bytes"`
		FileName string                `json:"file_name"`
		Preview  supportreport.Preview `json:"preview"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &built); err != nil || len(built.ID) != 32 || built.Size == 0 {
		t.Fatalf("POST body %s (%v)", rec.Body, err)
	}
	if len(built.Preview.Files) != 1 || strings.Contains(built.Preview.Files[0].Preview, "192.168.1.9") || !strings.HasPrefix(built.FileName, "youeye-report-") {
		t.Fatalf("preview %+v", built.Preview)
	}
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/support/report/"+built.ID, nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/gzip" || int64(rec.Body.Len()) != built.Size {
		t.Fatalf("GET = %d %q %d", rec.Code, rec.Header().Get("Content-Type"), rec.Body.Len())
	}
	gz, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	var names []string
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		names = append(names, h.Name)
	}
	if strings.Join(names, ",") != "youeye-report/README.txt,youeye-report/manifest.json,youeye-report/redaction.json,youeye-report/logs/x.txt" {
		t.Fatalf("archive holds %v", names)
	}
	// A second build replaces the first: one report at a time in /run.
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/support/report", nil))
	entries, _ := os.ReadDir(s.supportDir())
	if len(entries) != 1 || strings.HasPrefix(entries[0].Name(), built.ID) {
		t.Fatalf("kept files after a second build: %v", entries)
	}
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/support/report/"+built.ID, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("the replaced report is gone: %d", rec.Code)
	}
}

func TestSupportReportRefusesUnknownAndExpiredIDs(t *testing.T) {
	s := supportTestServer(t, fakeReport)
	for _, path := range []string{"/api/support/report/../../etc/passwd", "/api/support/report/abc", "/api/support/report/" + strings.Repeat("a", 32)} {
		req := httptest.NewRequest(http.MethodGet, "/api/support/report/x", nil)
		req.URL.Path = path
		rec := httptest.NewRecorder()
		s.handleSupportReportFile(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d", path, rec.Code)
		}
	}
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/support/report", nil))
	var built struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &built)
	s.supportReport.built = time.Now().Add(-supportReportKeep - time.Minute)
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/support/report/"+built.ID, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expired report = %d", rec.Code)
	}
	if _, err := os.Stat(filepath.Join(s.supportDir(), built.ID+".tar.gz")); !os.IsNotExist(err) {
		t.Fatal("an expired report's file is removed")
	}
}

func TestSupportReportOneBuildAtATime(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{})
	s := supportTestServer(t, func(ctx context.Context) (*supportreport.Report, error) {
		close(started)
		<-release
		return fakeReport(ctx)
	})
	done := make(chan int)
	go func() {
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/support/report", nil))
		done <- rec.Code
	}()
	<-started
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/support/report", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("second build = %d", rec.Code)
	}
	close(release)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("first build = %d", code)
	}
}

func TestSupportReportStreamsDirectly(t *testing.T) {
	s := supportTestServer(t, fakeReport)
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/support/report", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Disposition"), "youeye-report-") {
		t.Fatalf("GET = %d %v", rec.Code, rec.Header())
	}
	if entries, _ := os.ReadDir(s.supportDir()); len(entries) != 0 {
		t.Fatal("a streamed report keeps nothing")
	}
	s2 := supportTestServer(t, func(context.Context) (*supportreport.Report, error) { return nil, errors.New("boom") })
	rec = httptest.NewRecorder()
	s2.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/support/report", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("failed build = %d", rec.Code)
	}
}
