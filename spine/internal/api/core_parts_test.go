package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/container"
)

func TestCoreUIPassesWhatTheControlPanelAsksFor(t *testing.T) {
	var got []container.UIOptions
	old := coreEnsureUI
	coreEnsureUI = func(_ context.Context, opts container.UIOptions) error {
		got = append(got, opts)
		if len(got) == 3 {
			return errors.New("no image")
		}
		return nil
	}
	t.Cleanup(func() { coreEnsureUI = old })
	s := &Server{}
	for _, body := range []string{``, `{"start":true,"restart":true}`} {
		w := httptest.NewRecorder()
		s.handleCoreUI(w, httptest.NewRequest(http.MethodPost, "/api/core/ui", strings.NewReader(body)))
		if w.Code != http.StatusOK {
			t.Fatalf("%q: %d %s", body, w.Code, w.Body)
		}
	}
	if len(got) != 2 || got[0] != (container.UIOptions{}) || got[1] != (container.UIOptions{Start: true, Restart: true}) {
		t.Fatalf("options %+v", got)
	}
	w := httptest.NewRecorder()
	s.handleCoreUI(w, httptest.NewRequest(http.MethodPost, "/api/core/ui", strings.NewReader(`{}`)))
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "no image") {
		t.Fatalf("a failure: %d %s", w.Code, w.Body)
	}
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		w := httptest.NewRecorder()
		s.handleCoreUI(w, httptest.NewRequest(method, "/api/core/ui", nil))
		if w.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s = %d", method, w.Code)
		}
	}
}

func TestCoreIdentityRestartAnswersOnceYouEyeIDIsBack(t *testing.T) {
	calls := 0
	old := coreRestartIdentity
	coreRestartIdentity = func(context.Context) error {
		calls++
		if calls == 2 {
			return errors.New("no signing keys")
		}
		return nil
	}
	t.Cleanup(func() { coreRestartIdentity = old })
	s := &Server{}
	w := httptest.NewRecorder()
	s.handleCoreIdentityRestart(w, httptest.NewRequest(http.MethodPost, "/api/core/identity/restart", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	w = httptest.NewRecorder()
	s.handleCoreIdentityRestart(w, httptest.NewRequest(http.MethodPost, "/api/core/identity/restart", nil))
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "no signing keys") {
		t.Fatalf("a failure: %d %s", w.Code, w.Body)
	}
	w = httptest.NewRecorder()
	s.handleCoreIdentityRestart(w, httptest.NewRequest(http.MethodGet, "/api/core/identity/restart", nil))
	if w.Code != http.StatusMethodNotAllowed || calls != 2 {
		t.Fatalf("GET = %d (%d calls)", w.Code, calls)
	}
}
