package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/appexec"
)

type fakeAppExec struct {
	put     []appexec.Registration
	putErr  error
	deleted []string
}

func (f *fakeAppExec) Put(_ context.Context, reg appexec.Registration) (appexec.Status, error) {
	f.put = append(f.put, reg)
	return appexec.Status{Registration: reg, Listening: f.putErr == nil}, f.putErr
}

func (f *fakeAppExec) Get(appID string) (appexec.Status, bool) {
	for _, reg := range f.put {
		if reg.AppID == appID {
			return appexec.Status{Registration: reg}, true
		}
	}
	return appexec.Status{}, false
}

func (f *fakeAppExec) List() []appexec.Status { return nil }

func (f *fakeAppExec) Delete(appID string) bool {
	f.deleted = append(f.deleted, appID)
	return true
}

func TestHandleAppExec(t *testing.T) {
	fake := &fakeAppExec{}
	server := &Server{appExec: fake}
	do := func(method, path, body string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		server.handleAppExec(recorder, httptest.NewRequest(method, path, strings.NewReader(body)))
		return recorder
	}

	body := `{"installationId":"i1","network":"yeapp1","main":"app-nod-main","sidecars":{"nod-workspace":"app-nod-nod-workspace"}}`
	if got := do(http.MethodPut, "/api/app-exec/nod", body); got.Code != http.StatusOK || len(fake.put) != 1 || fake.put[0].AppID != "nod" {
		t.Fatalf("PUT = %d %s %+v", got.Code, got.Body, fake.put)
	}
	if got := do(http.MethodGet, "/api/app-exec/nod", ""); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"app-nod-main"`) {
		t.Fatalf("GET = %d %s", got.Code, got.Body)
	}
	if got := do(http.MethodGet, "/api/app-exec/other", ""); got.Code != http.StatusNotFound {
		t.Fatalf("GET other = %d", got.Code)
	}
	if got := do(http.MethodPut, "/api/app-exec/other", `{"appId":"nod","network":"yeapp1","main":"m","sidecars":{}}`); got.Code != http.StatusBadRequest {
		t.Fatalf("PUT with another app's id = %d", got.Code)
	}
	if got := do(http.MethodPut, "/api/app-exec/nod", `{"network":"yeapp1","privileged":true}`); got.Code != http.StatusBadRequest {
		t.Fatalf("PUT with an unknown field = %d", got.Code)
	}
	if got := do(http.MethodPost, "/api/app-exec/nod", body); got.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST = %d", got.Code)
	}
	if got := do(http.MethodDelete, "/api/app-exec/nod", ""); got.Code != http.StatusOK || len(fake.deleted) != 1 {
		t.Fatalf("DELETE = %d %v", got.Code, fake.deleted)
	}
}

func TestHandleAppExecRefusesARegistrationSpineRejects(t *testing.T) {
	manager := appexec.NewManager(nil, "")
	server := &Server{appExec: manager}
	recorder := httptest.NewRecorder()
	server.handleAppExec(recorder, httptest.NewRequest(http.MethodPut, "/api/app-exec/nod",
		strings.NewReader(`{"network":"yeapp1","main":"app-nod-main","sidecars":{"main":"app-nod-main"}}`)))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("PUT = %d %s", recorder.Code, recorder.Body)
	}
}
