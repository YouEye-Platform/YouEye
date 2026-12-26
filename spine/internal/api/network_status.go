package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/networkstatus"
)

type networkStatusService interface {
	Status() (networkstatus.Status, error)
}

// networkChangeService is networkchange.Manager; cmd sets it (SetNetworkChange),
// tests replace it. Without one the box's address can't be changed here.
type networkChangeService interface {
	Start(networkchange.Request, string) (networkchange.Record, error)
	Keep() (networkchange.Record, error)
	Undo() (networkchange.Record, error)
}

// SetNetworkChange lets the API change the box's network setting.
func (server *Server) SetNetworkChange(service networkChangeService) { server.networkChange = service }

// wifiScans runs one look for Wi-Fi networks at a time. Settings asks again by
// itself while its sheet is open, and a change must have the radio to itself.
type wifiScans struct {
	supported func() bool
	pending   func() error
	scan      func(context.Context) wifi.Result

	mu     sync.Mutex
	held   int
	cancel context.CancelFunc
	slot   sync.Mutex
}

func newWiFiScans() *wifiScans {
	return &wifiScans{
		supported: wifi.Supported,
		pending:   func() error { return networkchange.Pending(networkchange.DefaultRoot) },
		scan:      wifi.Scan,
	}
}

// look answers "busy" when another look runs, a change is unfinished or one
// ended this look: the caller keeps the list it has.
func (scans *wifiScans) look(parent context.Context) wifi.Result {
	busy := wifi.Result{State: "busy"}
	scans.mu.Lock()
	if scans.held > 0 || !scans.slot.TryLock() {
		scans.mu.Unlock()
		return busy
	}
	defer scans.slot.Unlock()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	scans.cancel = cancel
	scans.mu.Unlock()
	if scans.pending() != nil {
		return busy
	}
	result := scans.scan(ctx)
	if ctx.Err() != nil {
		return busy
	}
	return result
}

// hold ends a running look and lets none begin until release.
func (scans *wifiScans) hold() (release func()) {
	scans.mu.Lock()
	scans.held++
	if scans.cancel != nil {
		scans.cancel()
	}
	scans.mu.Unlock()
	scans.slot.Lock()
	return func() {
		scans.slot.Unlock()
		scans.mu.Lock()
		scans.held--
		scans.mu.Unlock()
	}
}

// The box's network setting.
//
//	GET  /api/appliance/network        the live and saved setting, and the last change
//	PUT  /api/appliance/network        {ipv4:{mode:"dhcp"}|{mode:"static",address,gateway,dns}, keep?}
//	                                   202 {change}; 400 {error, field}; 409 {code, error}
//	POST /api/appliance/network/scan   {state, networks}; "busy" when nothing was looked for
//	POST /api/appliance/network/keep   200 {change}; 409 {code:"nothing_pending"}
//	POST /api/appliance/network/undo   202 {change}; 409 {code:"nothing_pending"}
func (server *Server) handleNetworkStatus(response http.ResponseWriter, request *http.Request) {
	route := request.Method + " " + request.URL.Path
	switch route {
	case "POST /api/appliance/network/scan", "GET /api/appliance/network", "PUT /api/appliance/network", "POST /api/appliance/network/keep", "POST /api/appliance/network/undo":
	default:
		errorResponse(response, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !server.requireSealedAppliance(response) {
		return
	}
	if request.Method == http.MethodGet {
		status, err := server.networkStatus.Status()
		if err != nil {
			errorResponse(response, err.Error(), http.StatusConflict)
			return
		}
		jsonResponse(response, status)
		return
	}
	if server.networkChange == nil {
		errorResponse(response, "this box can't change its network setting here", http.StatusNotImplemented)
		return
	}
	if route == "POST /api/appliance/network/scan" {
		if !server.wifiScans.supported() {
			errorResponse(response, "This System has no Wi-Fi support", http.StatusNotImplemented)
			return
		}
		jsonResponse(response, server.wifiScans.look(request.Context()))
		return
	}
	var (
		record networkchange.Record
		err    error
		status = http.StatusOK
	)
	switch route {
	case "PUT /api/appliance/network":
		var body networkchange.Request
		decoder := json.NewDecoder(http.MaxBytesReader(response, request.Body, 16*1024))
		if decodeErr := decodeOne(decoder, &body); decodeErr != nil {
			jsonStatusResponse(response, map[string]string{"error": "invalid network change request", "field": "mode"}, http.StatusBadRequest)
			return
		}
		func() {
			defer server.wifiScans.hold()()
			record, err = server.networkChange.Start(body, "settings")
		}()
		status = http.StatusAccepted
	case "POST /api/appliance/network/keep":
		record, err = server.networkChange.Keep()
	case "POST /api/appliance/network/undo":
		record, err = server.networkChange.Undo()
		status = http.StatusAccepted
	}
	var field *networkchange.FieldError
	var conflict *networkchange.ConflictError
	switch {
	case errors.As(err, &field):
		jsonStatusResponse(response, map[string]string{"error": field.Message, "field": field.Field}, http.StatusBadRequest)
	case errors.As(err, &conflict):
		jsonStatusResponse(response, map[string]string{"error": conflict.Message, "code": conflict.Code}, http.StatusConflict)
	case err != nil:
		errorResponse(response, err.Error(), http.StatusInternalServerError)
	default:
		jsonStatusResponse(response, map[string]networkchange.Record{"change": record.View()}, status)
	}
}
