package api

import (
	"net/http"

	"github.com/youeye-platform/YouEye/spine/internal/hostdevices"
)

// hostDevicesService lists what the box can hand to an app: its USB devices and the wired interface apps on the
// home network join. Both are reads; Spine changes nothing on the host for them.
type hostDevicesService interface {
	USB() (hostdevices.USBList, error)
	LAN() hostdevices.LANParent
}

func (server *Server) handleHostUSB(response http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet {
		errorResponse(response, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !server.requireSealedAppliance(response) {
		return
	}
	list, err := server.hostDevices.USB()
	if err != nil {
		errorResponse(response, err.Error(), http.StatusConflict)
		return
	}
	jsonResponse(response, list)
}

func (server *Server) handleHostLAN(response http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet {
		errorResponse(response, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !server.requireSealedAppliance(response) {
		return
	}
	jsonResponse(response, server.hostDevices.LAN())
}
