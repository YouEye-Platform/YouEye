package api

import (
	"encoding/json"
	"errors"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"net/http"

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

// The box's network setting.
//
//	GET  /api/appliance/network        the live and saved setting, and the last change
//	PUT  /api/appliance/network        {ipv4:{mode:"dhcp"}|{mode:"static",address,gateway,dns}, keep?}
//	                                   202 {change}; 400 {error, field}; 409 {code, error}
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
		if !wifi.Supported() {
			errorResponse(response, "This System has no Wi-Fi support", http.StatusNotImplemented)
			return
		}
		jsonResponse(response, wifi.Scan(request.Context()))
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
		record, err = server.networkChange.Start(body, "settings")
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
