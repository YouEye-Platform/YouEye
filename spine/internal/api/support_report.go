package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

// The diagnostics report over the API. The Control Panel asks for a build, shows the preview, and then
// downloads that same file. The file lives only in /run (memory), for at most
// supportReportKeep, until the next build, or until Spine restarts: never on State or Data.

// SupportReportBuilder builds a report; the command package supplies it (the collectors live there).
type SupportReportBuilder func(ctx context.Context) (*supportreport.Report, error)

const supportReportKeep = 15 * time.Minute

var supportReportIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

type supportReportStore struct {
	mu       sync.Mutex
	building bool
	dir      string
	id       string
	built    time.Time
	size     int64
}

// SetSupportReport wires the report builder.
func (s *Server) SetSupportReport(build SupportReportBuilder) { s.supportReportBuild = build }

func (s *Server) supportDir() string {
	if s.supportReport.dir != "" {
		return s.supportReport.dir
	}
	return "/run/youeye/support-report"
}

func (s *Server) handleSupportReport(w http.ResponseWriter, r *http.Request) {
	if s.supportReportBuild == nil {
		errorResponse(w, "diagnostics report is not available in this build", http.StatusNotImplemented)
		return
	}
	switch r.Method {
	case http.MethodPost:
		s.buildAndKeepSupportReport(w, r)
	case http.MethodGet:
		s.buildAndStreamSupportReport(w, r)
	default:
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) startSupportBuild() bool {
	s.supportReport.mu.Lock()
	defer s.supportReport.mu.Unlock()
	if s.supportReport.building {
		return false
	}
	s.supportReport.building = true
	return true
}

func (s *Server) endSupportBuild() {
	s.supportReport.mu.Lock()
	s.supportReport.building = false
	s.supportReport.mu.Unlock()
}

func (s *Server) buildSupport(r *http.Request) (*supportreport.Report, error) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	return s.supportReportBuild(ctx)
}

// POST /api/support/report: build, keep the file in /run, answer the preview and the id to download it by.
func (s *Server) buildAndKeepSupportReport(w http.ResponseWriter, r *http.Request) {
	if !s.startSupportBuild() {
		errorResponse(w, "a diagnostics report is being built; try again in a moment", http.StatusConflict)
		return
	}
	defer s.endSupportBuild()
	rep, err := s.buildSupport(r)
	if err != nil {
		errorResponse(w, "diagnostics report failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	id, size, err := s.keepSupportReport(rep)
	if err != nil {
		errorResponse(w, "diagnostics report could not be kept for download: "+err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, map[string]any{
		"id": id, "size_bytes": size, "file_name": supportReportFileName(rep),
		"expires_at": time.Now().Add(supportReportKeep).UTC().Format(time.RFC3339),
		"preview":    rep.Preview(8 << 10),
	})
}

func (s *Server) keepSupportReport(rep *supportreport.Report) (string, int64, error) {
	dir := s.supportDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", 0, err
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", 0, err
	}
	id := hex.EncodeToString(raw)
	path := filepath.Join(dir, id+".tar.gz")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", 0, err
	}
	if err := rep.WriteTarGz(f); err != nil {
		f.Close()
		os.Remove(path)
		return "", 0, err
	}
	if err := f.Close(); err != nil {
		os.Remove(path)
		return "", 0, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", 0, err
	}
	s.supportReport.mu.Lock()
	s.supportReport.id, s.supportReport.built, s.supportReport.size = id, time.Now(), info.Size()
	s.supportReport.mu.Unlock()
	// One report at a time: the previous one (and anything a restart left) goes.
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			if e.Name() != id+".tar.gz" {
				os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	return id, info.Size(), nil
}

// GET /api/support/report: build and stream at once (no preview, nothing kept).
func (s *Server) buildAndStreamSupportReport(w http.ResponseWriter, r *http.Request) {
	if !s.startSupportBuild() {
		errorResponse(w, "a diagnostics report is being built; try again in a moment", http.StatusConflict)
		return
	}
	defer s.endSupportBuild()
	rep, err := s.buildSupport(r)
	if err != nil {
		errorResponse(w, "diagnostics report failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, supportReportFileName(rep)))
	w.Header().Set("Cache-Control", "no-store")
	_ = rep.WriteTarGz(w)
}

// GET /api/support/report/<id>: the file a POST built.
func (s *Server) handleSupportReportFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	id := strings.TrimPrefix(r.URL.Path, "/api/support/report/")
	if !supportReportIDRe.MatchString(id) {
		errorResponse(w, "unknown diagnostics report", http.StatusNotFound)
		return
	}
	s.supportReport.mu.Lock()
	current, built := s.supportReport.id, s.supportReport.built
	s.supportReport.mu.Unlock()
	path := filepath.Join(s.supportDir(), id+".tar.gz")
	if id != current || time.Since(built) > supportReportKeep {
		if id == current {
			os.Remove(path)
		}
		errorResponse(w, "this diagnostics report has expired; build a new one", http.StatusNotFound)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		errorResponse(w, "this diagnostics report has expired; build a new one", http.StatusNotFound)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Length", fmt.Sprint(info.Size()))
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="youeye-report-%s.tar.gz"`, built.UTC().Format("20060102-150405")))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.Copy(w, f)
}

func supportReportFileName(rep *supportreport.Report) string {
	t, err := time.Parse(time.RFC3339, rep.Manifest.GeneratedAt)
	if err != nil {
		t = time.Now()
	}
	return "youeye-report-" + t.UTC().Format("20060102-150405") + ".tar.gz"
}
