package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAppLogsAnswersRedactedParts(t *testing.T) {
	var asked struct {
		app   string
		lines int
	}
	s := &Server{mux: http.NewServeMux()}
	s.SetAppLogs(func(_ context.Context, app string, lines int) ([]AppLogPart, error) {
		asked.app, asked.lines = app, lines
		if app == "missing" {
			return nil, nil
		}
		return []AppLogPart{{Container: "app-" + app, Role: "main", Text: "ready\n"}}, nil
	})
	s.mux.HandleFunc("/api/apps/logs", s.handleAppLogs)

	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/apps/logs?app=jelly&lines=9000", nil))
	var body struct {
		App        string       `json:"app"`
		Lines      int          `json:"lines"`
		Redacted   bool         `json:"redacted"`
		Containers []AppLogPart `json:"containers"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &body) != nil || !body.Redacted || body.Lines != appLogsMaxLines ||
		len(body.Containers) != 1 || asked.lines != appLogsMaxLines || asked.app != "jelly" {
		t.Fatalf("answer %d %s (asked %+v)", rec.Code, rec.Body, asked)
	}
	for url, want := range map[string]int{
		"/api/apps/logs?app=missing":            http.StatusNotFound,
		"/api/apps/logs?app=../etc":             http.StatusBadRequest,
		"/api/apps/logs?app=Jelly":              http.StatusBadRequest,
		"/api/apps/logs?app=jelly&lines=0":      http.StatusBadRequest,
		"/api/apps/logs?app=jelly&lines=twelve": http.StatusBadRequest,
	} {
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
		if rec.Code != want {
			t.Errorf("%s = %d, want %d", url, rec.Code, want)
		}
	}
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/apps/logs?app=jelly", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST = %d", rec.Code)
	}
}
