package wsd

import (
	"bytes"
	"encoding/xml"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWindows(t *testing.T) {
	e := newEndpoint("test", "my-box", "192.0.2.1")
	if e.id != newEndpoint("test\n", "renamed", "192.0.2.2").id || e.id == newEndpoint("other", "", "").id {
		t.Fatal("endpoint identity")
	}
	msg := func(action, body string) []byte {
		return []byte(`<s:Envelope xmlns:s="` + soap + `" xmlns:a="` + addr + `" xmlns:d="` + disc + `" xmlns:p="` + device + `"><s:Header><a:Action>` + action + `</a:Action><a:MessageID>urn:uuid:123</a:MessageID></s:Header><s:Body>` + body + `</s:Body></s:Envelope>`)
	}
	probe := msg(disc+"/Probe", "<d:Probe><d:Types>p:Device</d:Types></d:Probe>")
	resolve := msg(disc+"/Resolve", "<d:Resolve>"+e.reference()+"</d:Resolve>")
	for _, pair := range []struct {
		answer []byte
		want   string
	}{
		{e.reply(probe, false), "ProbeMatches"}, {e.reply(resolve, false), "ResolveMatches"}, {e.discovery("Hello", ""), "Hello"}, {e.discovery("Bye", ""), "Bye"},
	} {
		if !bytes.Contains(pair.answer, []byte(pair.want)) || !bytes.Contains(pair.answer, []byte(e.id)) || xml.Unmarshal(pair.answer, new(any)) != nil {
			t.Fatalf("%s %s", pair.want, pair.answer)
		}
	}
	for _, bad := range [][]byte{probe[:len(probe)-3], append(probe, probe...), append(probe, bytes.Repeat([]byte(" "), maxPacket)...), bytes.ReplaceAll(probe, []byte("p:Device"), []byte("p:Printer")), bytes.ReplaceAll(probe, []byte(device), []byte("other")), bytes.ReplaceAll(resolve, []byte(e.id), []byte("other")), msg(disc+"/Probe", ""), msg(disc+"/Probe", "<d:Resolve/>")} {
		if e.reply(bad, false) != nil {
			t.Fatal("accepted wrong discovery request")
		}
	}
	w := httptest.NewRecorder()
	e.serve(w, httptest.NewRequest("POST", e.url, bytes.NewReader(msg(transfer+"/Get", ""))))
	if w.Code != 200 || !strings.Contains(w.Body.String(), "<pub:Computer>my-box/Workgroup:WORKGROUP</pub:Computer>") {
		t.Fatal(w.Code, w.Body)
	}
}
