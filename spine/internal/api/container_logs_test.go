package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHandleContainerLogs(t *testing.T) {
	s := &Server{}
	call := func(method, query string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		s.handleContainerLogs(rec, httptest.NewRequest(method, "/api/containers/logs?"+query, nil))
		return rec
	}
	if rec := call(http.MethodGet, "name=app-notes"); rec.Code != http.StatusNotImplemented {
		t.Fatalf("no reader: %d", rec.Code)
	}
	var asked []string
	lines := 0
	s.SetContainerLogs(func(_ context.Context, name string, n int) (*ContainerLog, error) {
		asked, lines = append(asked, name), n
		switch name {
		case "gone":
			return nil, nil
		case "broken":
			return nil, errors.New("Incus does not answer")
		}
		return &ContainerLog{Name: name, Source: "console", Text: "hello\n"}, nil
	})
	rec := call(http.MethodGet, "name=app-notes&lines=9000")
	var body struct {
		Name, Source, Text string
		Lines              int
		Redacted           bool
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &body) != nil || body.Name != "app-notes" || body.Text != "hello\n" ||
		body.Lines != 500 || lines != 500 || !body.Redacted {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if call(http.MethodGet, "name=gone").Code != http.StatusNotFound || call(http.MethodGet, "name=broken").Code != http.StatusInternalServerError {
		t.Error("a missing or unreadable container")
	}
	asked = nil
	for _, query := range []string{"", "name=", "name=..", "name=../app-notes", "name=app%2Fnotes", "name=-x", "name=a%00b", "name=lab_x", "name=app-notes&lines=0", "name=app-notes&lines=x"} {
		if rec := call(http.MethodGet, query); rec.Code != http.StatusBadRequest {
			t.Errorf("%q: %d", query, rec.Code)
		}
	}
	if call(http.MethodPost, "name=app-notes").Code != http.StatusMethodNotAllowed || asked != nil {
		t.Errorf("asked %v", asked)
	}
}

type fakeUsage struct{ period string }

func (f *fakeUsage) Usage(_ context.Context, period string) (any, error) {
	f.period = period
	if period == "year" {
		return nil, errors.New("no cgroups")
	}
	return map[string]string{"schema": "x"}, nil
}

func TestHandleUsage(t *testing.T) {
	s := &Server{}
	call := func(method, query string) int {
		rec := httptest.NewRecorder()
		s.handleUsage(rec, httptest.NewRequest(method, "/api/appliance/usage"+query, nil))
		return rec.Code
	}
	if code := call(http.MethodGet, ""); code != http.StatusNotImplemented {
		t.Error(code)
	}
	fake := &fakeUsage{}
	s.SetUsage(fake)
	if call(http.MethodGet, "") != http.StatusOK || fake.period != "" || call(http.MethodGet, "?range=month") != http.StatusOK || fake.period != "month" {
		t.Error("the period does not arrive")
	}
	if call(http.MethodGet, "?range=week") != http.StatusBadRequest || call(http.MethodPost, "") != http.StatusMethodNotAllowed || call(http.MethodGet, "?range=year") != http.StatusServiceUnavailable {
		t.Error("a wrong request")
	}
}
