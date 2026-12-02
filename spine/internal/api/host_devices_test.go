package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/hostdevices"
)

type fakeHostDevices struct{}

func (fakeHostDevices) USB() (hostdevices.USBList, error) {
	return hostdevices.USBList{Schema: hostdevices.USBSchema, Devices: []hostdevices.USBDevice{{
		ID: "1-1.4", VendorID: "10c4", ProductID: "ea60", Product: "Zigbee dongle", SerialPorts: []string{"usb-Example_Zigbee-if00-port0"},
	}}}, nil
}

func (fakeHostDevices) LAN() hostdevices.LANParent {
	return hostdevices.LANParent{Schema: hostdevices.LANSchema, Kind: "wired", Interface: "enp1s0", Address: "192.0.2.10", Gateway: "192.0.2.1"}
}

func TestHostDevicesAPIIsSealedAndReadOnly(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	server.hostDevices = fakeHostDevices{}
	for _, c := range []struct {
		path    string
		handler http.HandlerFunc
		field   string
		want    string
	}{
		{"/api/appliance/usb", server.handleHostUSB, "schema", hostdevices.USBSchema},
		{"/api/appliance/lan", server.handleHostLAN, "kind", "wired"},
	} {
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, c.path, nil))
		var body map[string]any
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &body) != nil || body[c.field] != c.want {
			t.Fatalf("GET %s status=%d body=%s", c.path, response.Code, response.Body.String())
		}
		response = httptest.NewRecorder()
		c.handler(response, httptest.NewRequest(http.MethodPost, c.path, nil))
		if response.Code != http.StatusMethodNotAllowed {
			t.Fatalf("POST %s status=%d", c.path, response.Code)
		}
	}
	// Outside a sealed appliance image the box has nothing to hand out.
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeMutableHost}, nil, nil
	}
	response := httptest.NewRecorder()
	server.handleHostUSB(response, httptest.NewRequest(http.MethodGet, "/api/appliance/usb", nil))
	if response.Code == http.StatusOK {
		t.Fatalf("unsealed GET usb status=%d", response.Code)
	}
}
