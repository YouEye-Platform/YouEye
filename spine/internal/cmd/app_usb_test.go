package cmd

import (
	"reflect"
	"testing"
)

func TestAppUSBRowsShowWhatWasGivenAndWhetherItIsPluggedIn(t *testing.T) {
	rows := appUSBRows([]interface{}{
		map[string]interface{}{"label": "Zigbee radio", "assigned": map[string]interface{}{"product": "Zigbee dongle", "present": true}},
		map[string]interface{}{"label": "Z-Wave radio", "assigned": map[string]interface{}{"vendorid": "0658", "productid": "0200", "present": false}},
		map[string]interface{}{"label": "Printer\x1b[31m", "assigned": nil},
	})
	want := [][]string{{"Zigbee radio", "Zigbee dongle", "yes"}, {"Z-Wave radio", "0658:0200", "no"}, {"Printer", "-", "-"}}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %q, want %q", rows, want)
	}
}

func TestHostUSBRowsListSerialPorts(t *testing.T) {
	rows := hostUSBRows([]interface{}{
		map[string]interface{}{"label": "Zigbee dongle (10c4:ea60)", "vendorId": "10c4", "productId": "ea60", "serialPorts": []interface{}{"usb-Example-if00-port0"}},
		map[string]interface{}{"label": "USB device 0627:0001", "vendorId": "0627", "productId": "0001", "serialPorts": []interface{}{}},
	})
	want := [][]string{{"Zigbee dongle (10c4:ea60)", "10c4:ea60", "usb-Example-if00-port0"}, {"USB device 0627:0001", "0627:0001", "-"}}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %q, want %q", rows, want)
	}
}
