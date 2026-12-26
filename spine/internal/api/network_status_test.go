package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/networkstatus"
)

type fakeNetworkStatusService struct{ status networkstatus.Status }

func (service fakeNetworkStatusService) Status() (networkstatus.Status, error) {
	return service.status, nil
}

func TestNetworkStatusAPIIsSealedReadOnlyAndSafe(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	server.networkStatus = fakeNetworkStatusService{status: networkstatus.Status{
		Schema: networkstatus.StatusSchema, Phase: "ready", Adapter: "ens18", Kind: "ethernet", IPv4Mode: "dhcp", IPv4Address: "192.0.2.10",
	}}
	request := httptest.NewRequest(http.MethodGet, "/api/appliance/network", nil)
	response := httptest.NewRecorder()
	server.handleNetworkStatus(response, request)
	if response.Code != http.StatusOK || response.Body.String() == "" {
		t.Fatalf("GET status=%d body=%s", response.Code, response.Body.String())
	}
	request = httptest.NewRequest(http.MethodPost, "/api/appliance/network", nil)
	response = httptest.NewRecorder()
	server.handleNetworkStatus(response, request)
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("network mutation status=%d", response.Code)
	}
}

type fakeNetworkChangeService struct {
	started []networkchange.Request
	err     error
	keepErr error
}

func (service *fakeNetworkChangeService) Start(request networkchange.Request, by string) (networkchange.Record, error) {
	if service.err != nil {
		return networkchange.Record{}, service.err
	}
	service.started = append(service.started, request)
	return networkchange.Record{Schema: networkchange.Schema, ID: "netchange-1", Phase: networkchange.PhaseApplying, Requested: request.IPv4,
		RequestedBy: by, AbsentFiles: []string{"last-good-profile.json"}}, nil
}

func (service *fakeNetworkChangeService) Keep() (networkchange.Record, error) {
	return networkchange.Record{Schema: networkchange.Schema, ID: "netchange-1", Phase: networkchange.PhaseKept}, service.keepErr
}

func (service *fakeNetworkChangeService) Undo() (networkchange.Record, error) {
	return networkchange.Record{Schema: networkchange.Schema, ID: "netchange-1", Phase: networkchange.PhaseWaitingKeep, Decision: "undo"}, service.keepErr
}

func TestNetworkChangeAPI(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	call := func(method, path, body string) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(method, path, strings.NewReader(body)))
		return response
	}
	if response := call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"dhcp"}}`); response.Code != http.StatusNotImplemented {
		t.Fatalf("without a change service: %d %s", response.Code, response.Body)
	}
	service := &fakeNetworkChangeService{}
	server.SetNetworkChange(service)
	response := call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"static","address":"192.0.2.50/24","gateway":"192.0.2.1","dns":"192.0.2.1"},"keep":true}`)
	if response.Code != http.StatusAccepted || !strings.Contains(response.Body.String(), `"change":{"schema":"youeye.network-change.v1"`) ||
		strings.Contains(response.Body.String(), "absent_files") || !strings.Contains(response.Body.String(), `"requested_by":"settings"`) {
		t.Fatalf("PUT: %d %s", response.Code, response.Body)
	}
	if len(service.started) != 1 || !service.started[0].Keep || service.started[0].IPv4.Address != "192.0.2.50/24" {
		t.Fatalf("started: %+v", service.started)
	}
	if response := call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"dhcp"}} {}`); response.Code != http.StatusBadRequest {
		t.Fatalf("trailing JSON: %d", response.Code)
	}
	response = call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"dhcp"},"wifi":{"ssid":"Home","password":"fixture-only"}}`)
	if response.Code != 202 || strings.Contains(response.Body.String(), "fixture-only") || len(service.started) != 2 || service.started[1].WiFi == nil {
		t.Fatal("wireless request or response")
	}
	service.err = &networkchange.FieldError{Field: "gateway", Message: "The gateway must be an address in the box's own subnet."}
	if response := call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"static"}}`); response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), `"field":"gateway"`) {
		t.Fatalf("field error: %d %s", response.Code, response.Body)
	}
	service.err = &networkchange.ConflictError{Code: "busy", Message: "A System update is waiting or running."}
	if response := call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"dhcp"}}`); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), `"code":"busy"`) {
		t.Fatalf("conflict: %d %s", response.Code, response.Body)
	}
	if response := call(http.MethodPost, "/api/appliance/network/keep", ``); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"phase":"kept"`) {
		t.Fatalf("keep: %d %s", response.Code, response.Body)
	}
	if response := call(http.MethodPost, "/api/appliance/network/undo", ``); response.Code != http.StatusAccepted {
		t.Fatalf("undo: %d %s", response.Code, response.Body)
	}
	service.keepErr = &networkchange.ConflictError{Code: "nothing_pending", Message: "No network change is waiting to be kept."}
	if response := call(http.MethodPost, "/api/appliance/network/keep", ``); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "nothing_pending") {
		t.Fatalf("keep with nothing: %d %s", response.Code, response.Body)
	}
	for _, route := range [][2]string{{http.MethodGet, "/api/appliance/network/keep"}, {http.MethodDelete, "/api/appliance/network"}, {http.MethodPost, "/api/appliance/network/other"}} {
		if response := call(route[0], route[1], ``); response.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s %s: %d", route[0], route[1], response.Code)
		}
	}
}

func TestWiFiScansRunOneAtATimeAndNeverDuringAChange(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	service := &fakeNetworkChangeService{}
	server.SetNetworkChange(service)
	var pending error
	began, finish := make(chan struct{}), make(chan struct{})
	ready := wifi.Result{State: "ready", Networks: []wifi.Network{{SSID: "Garden", Security: "WPA2", Signal: -50}}}
	server.wifiScans = &wifiScans{
		supported: func() bool { return true },
		pending:   func() error { return pending },
		scan: func(ctx context.Context) wifi.Result {
			began <- struct{}{}
			select {
			case <-finish:
				return ready
			case <-ctx.Done():
				return wifi.Result{State: "scan-failed"}
			}
		},
	}
	call := func(method, path, body string) string {
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(method, path, strings.NewReader(body)))
		return response.Body.String()
	}
	scan := func() string { return call(http.MethodPost, "/api/appliance/network/scan", `{}`) }
	const busy = `"state":"busy"`

	first := make(chan string, 1)
	go func() { first <- scan() }()
	<-began
	if answer := scan(); !strings.Contains(answer, busy) {
		t.Fatalf("a second scan: %s", answer)
	}
	finish <- struct{}{}
	if answer := <-first; !strings.Contains(answer, `"ssid":"Garden"`) {
		t.Fatalf("the first scan: %s", answer)
	}

	// A change ends a running scan instead of waiting for it.
	go func() { first <- scan() }()
	<-began
	if answer := call(http.MethodPut, "/api/appliance/network", `{"ipv4":{"mode":"dhcp"},"wifi":{"ssid":"Garden","password":"fixture-only"}}`); !strings.Contains(answer, `"phase":"applying"`) {
		t.Fatalf("change: %s", answer)
	}
	if answer := <-first; !strings.Contains(answer, busy) {
		t.Fatalf("the ended scan: %s", answer)
	}
	pending = networkchange.ErrPending
	if answer := scan(); !strings.Contains(answer, busy) {
		t.Fatalf("a scan during a change: %s", answer)
	}
	pending = nil
	go func() { first <- scan() }()
	<-began
	finish <- struct{}{}
	if answer := <-first; !strings.Contains(answer, `"state":"ready"`) {
		t.Fatalf("a scan after the change: %s", answer)
	}
}
