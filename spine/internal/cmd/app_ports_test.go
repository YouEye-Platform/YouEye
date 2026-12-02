package cmd

import (
	"reflect"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

func TestPortChangesCloseThenOpenThenAdd(t *testing.T) {
	changes, err := portChanges([]string{"mqtt", "voice=64740"}, []string{"web-admin"}, []string{"broker:udp:5683=5683", "main:both:27015=27016:game"})
	if err != nil {
		t.Fatal(err)
	}
	want := []map[string]interface{}{
		{"action": "close", "name": "web-admin"},
		{"action": "open", "name": "mqtt"},
		{"action": "open", "name": "voice", "host": 64740},
		{"action": "add", "container": "broker", "protocol": "udp", "containerPort": 5683, "host": 5683},
		{"action": "add", "container": "main", "protocol": "both", "containerPort": 27015, "host": 27016, "name": "game"},
	}
	if !reflect.DeepEqual(changes, want) {
		t.Fatalf("changes = %v\nwant %v", changes, want)
	}
}

func TestPortChangesRefuseBadFlags(t *testing.T) {
	for _, c := range []struct {
		open, close, add []string
		want             string
	}{
		{open: []string{"Voice"}, want: "port's name"},
		{open: []string{"voice=80"}, want: "1024 to 65535"},
		{open: []string{"voice=abc"}, want: "1024 to 65535"},
		{close: []string{""}, want: "port's name"},
		{add: []string{"main:sctp:1=2000"}, want: "tcp, udp or both"},
		{add: []string{"main:tcp:0=2000"}, want: "1 to 65535"},
		{add: []string{"main:tcp:1883"}, want: "write it as"},
		{add: []string{"main:tcp:1883=1883:Bad_Name"}, want: "lowercase"},
		{add: []string{"../x:tcp:1=2000"}, want: "container"},
	} {
		if _, err := portChanges(c.open, c.close, c.add); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v %v %v: err = %v, want %q", c.open, c.close, c.add, err, c.want)
		}
	}
}

func TestInstallPortChoices(t *testing.T) {
	choices, err := installPortChoices([]string{"mqtt=1884", "websocket=closed"})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(choices, map[string]interface{}{"mqtt": 1884, "websocket": "closed"}) {
		t.Fatalf("choices = %v", choices)
	}
	if none, err := installPortChoices(nil); none != nil || err != nil {
		t.Fatalf("no --port: %v %v, want no ports field", none, err)
	}
	for value, want := range map[string]string{"mqtt": "<name>=<number>", "mqtt=22": "1024 to 65535", "MQTT=1884": "<name>=<number>"} {
		if _, err := installPortChoices([]string{value}); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("--port %s: err = %v, want %q", value, err, want)
		}
	}
	if _, err := installPortChoices([]string{"mqtt=1884", "mqtt=1885"}); err == nil || !strings.Contains(err.Error(), "twice") {
		t.Errorf("twice: err = %v", err)
	}
}

func TestPortRefusalsSayWhatToDo(t *testing.T) {
	taken := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"Port 1883 is used by Mosquitto","code":"port-taken","portName":"mqtt","port":1883}`)}
	if got := installRefusal(taken).Error(); got != "Port 1883 is used by Mosquitto. Install with --port mqtt=<another number>, or --port mqtt=closed" {
		t.Errorf("install refusal = %q", got)
	}
	if got := portRefusal(taken).Error(); !strings.HasPrefix(got, "Port 1883 is used by Mosquitto. Choose another number") {
		t.Errorf("ports refusal = %q", got)
	}
	newer := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"This app needs a newer YouEye","code":"requires-newer-youeye","needsYouEye":"0.6.21"}`)}
	if got := installRefusal(newer).Error(); got != "This app needs a newer YouEye (needs YouEye 0.6.21)" {
		t.Errorf("newer refusal = %q", got)
	}
	escape := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"Port 1 is used by \u001b[31mX","code":"port-taken"}`)}
	if got := installRefusal(escape).Error(); strings.Contains(got, "\x1b") {
		t.Errorf("terminal escape kept: %q", got)
	}
}

func TestAppPortRowsSortByBoxPortAndShowTheAddress(t *testing.T) {
	rows := appPortRows([]interface{}{
		map[string]interface{}{"name": "voice", "container": "main", "protocol": "both", "host": float64(64738), "containerPort": float64(64738), "open": true},
		map[string]interface{}{"name": "mqtt", "container": "broker", "protocol": "tcp", "host": float64(1883), "containerPort": float64(1883), "open": false},
	}, "192.0.2.10")
	want := [][]string{
		{"mqtt (broker)", "TCP", "1883", "1883", "closed", "-"},
		{"voice", "TCP+UDP", "64738", "64738", "open", "192.0.2.10:64738"},
	}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %q\nwant %q", rows, want)
	}
}

func TestAppPortsCommandIsWired(t *testing.T) {
	found := false
	for _, sub := range appCmd.Commands() {
		if sub.Name() == "ports" {
			found = true
		}
	}
	if !found {
		t.Fatal("youeye app ports is not registered")
	}
	if appInstallCmd.Flags().Lookup("port") == nil {
		t.Fatal("youeye app install has no --port")
	}
}
