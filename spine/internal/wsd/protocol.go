// Package wsd publishes the box as a Windows computer using the April 2005
// discovery and August 2004 addressing dialects used by File Explorer.
package wsd

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/xml"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"time"
)

const (
	soap      = "http://www.w3.org/2003/05/soap-envelope"
	addr      = "http://schemas.xmlsoap.org/ws/2004/08/addressing"
	disc      = "http://schemas.xmlsoap.org/ws/2005/04/discovery"
	device    = "http://schemas.xmlsoap.org/ws/2006/02/devprof"
	pub       = "http://schemas.microsoft.com/windows/pub/2005/07"
	transfer  = "http://schemas.xmlsoap.org/ws/2004/09/transfer"
	mex       = "http://schemas.xmlsoap.org/ws/2004/09/mex"
	group     = "urn:schemas-xmlsoap-org:ws:2005:04:discovery"
	maxPacket = 32 << 10
)

func uuid(b []byte) string {
	b[6] = b[6]&15 | 0x40
	b[8] = b[8]&63 | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

type endpoint struct {
	id, url, name string
	version       int64
	sequence      atomic.Uint64
}

func newEndpoint(machine, name, ip string) *endpoint {
	sum := sha256.Sum256([]byte("youeye-wsd:" + strings.TrimSpace(machine)))
	id := uuid(sum[:16])
	return &endpoint{id: "urn:uuid:" + id, url: "http://" + ip + ":5357/" + id, name: name, version: time.Now().Unix()}
}

func (e *endpoint) reference() string {
	return "<a:EndpointReference><a:Address>" + e.id + "</a:Address></a:EndpointReference>"
}
func (e *endpoint) envelope(action, related, body string) []byte {
	id := make([]byte, 16)
	rand.Read(id)
	to := group
	var extra string
	if related != "" {
		to = addr + "/role/anonymous"
		var escaped bytes.Buffer
		xml.EscapeText(&escaped, []byte(related))
		extra = "<a:RelatesTo>" + escaped.String() + "</a:RelatesTo>"
	}
	if strings.HasPrefix(action, disc+"/") {
		extra += fmt.Sprintf(`<d:AppSequence InstanceId="%d" MessageNumber="%d"/>`, e.version, e.sequence.Add(1))
	}
	return fmt.Appendf(nil, `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="%s" xmlns:a="%s" xmlns:d="%s" xmlns:wsdp="%s" xmlns:pub="%s" xmlns:mex="%s">
<s:Header><a:To>%s</a:To><a:Action>%s</a:Action><a:MessageID>urn:uuid:%s</a:MessageID>%s</s:Header>
<s:Body>%s</s:Body></s:Envelope>`, soap, addr, disc, device, pub, mex, to, action, uuid(id), extra, body)
}
func (e *endpoint) discovery(kind, related string) []byte {
	body := e.reference()
	if kind != "Bye" {
		body += fmt.Sprintf("<d:Types>wsdp:Device pub:Computer</d:Types><d:XAddrs>%s</d:XAddrs><d:MetadataVersion>%d</d:MetadataVersion>", e.url, e.version)
	}
	body = "<d:" + kind + ">" + body + "</d:" + kind + ">"
	if related != "" {
		kind += "es"
		body = "<d:" + kind + ">" + body + "</d:" + kind + ">"
	}
	return e.envelope(disc+"/"+kind, related, body)
}
func (e *endpoint) metadata(related string) []byte {
	body := fmt.Sprintf(`<mex:Metadata>
<mex:MetadataSection Dialect="%[1]s/ThisDevice"><wsdp:ThisDevice>
<wsdp:FriendlyName>%[2]s</wsdp:FriendlyName><wsdp:FirmwareVersion>1</wsdp:FirmwareVersion><wsdp:SerialNumber>%[3]s</wsdp:SerialNumber>
</wsdp:ThisDevice></mex:MetadataSection>
<mex:MetadataSection Dialect="%[1]s/ThisModel"><wsdp:ThisModel><wsdp:Manufacturer>YouEye</wsdp:Manufacturer><wsdp:ModelName>Drive</wsdp:ModelName></wsdp:ThisModel></mex:MetadataSection>
<mex:MetadataSection Dialect="%[1]s/Relationship"><wsdp:Relationship Type="%[1]s/host"><wsdp:Host>%[4]s<wsdp:Types>pub:Computer</wsdp:Types><wsdp:ServiceId>%[3]s</wsdp:ServiceId><pub:Computer>%[2]s/Workgroup:WORKGROUP</pub:Computer></wsdp:Host></wsdp:Relationship></mex:MetadataSection>
</mex:Metadata>`, device, e.name, e.id, e.reference())
	return e.envelope(transfer+"/GetResponse", related, body)
}

// Only honor the supported SOAP paths. Resolve the QName prefixes in Types
// at the element where they occur (Windows can choose different prefixes).
func (e *endpoint) reply(packet []byte, httpGet bool) []byte {
	if len(packet) > maxPacket {
		return nil
	}
	dec := xml.NewDecoder(bytes.NewReader(packet))
	var stack []xml.StartElement
	var action, id, probeTypes, target, kind string
	var header, body, root bool
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil
		}
		switch t := tok.(type) {
		case xml.StartElement:
			stack = append(stack, t)
			switch len(stack) {
			case 1:
				if root || t.Name != (xml.Name{Space: soap, Local: "Envelope"}) {
					return nil
				}
				root = true
			case 2:
				if t.Name.Space != soap {
					return nil
				}
				switch t.Name.Local {
				case "Header":
					if header || body {
						return nil
					}
					header = true
				case "Body":
					if body {
						return nil
					}
					body = true
				default:
					return nil
				}
			case 3:
				if body {
					if kind != "" || t.Name.Space != disc {
						return nil
					}
					kind = t.Name.Local
					if kind != "Probe" && kind != "Resolve" {
						return nil
					}
				} else if t.Name.Space == addr && (t.Name.Local == "MessageID" || t.Name.Local == "Action") {
					var value string
					if dec.DecodeElement(&value, &t) != nil || len(value) > 512 || strings.TrimSpace(value) == "" {
						return nil
					}
					stack = stack[:2]
					if t.Name.Local == "MessageID" {
						if id != "" {
							return nil
						}
						id = value
					} else {
						if action != "" {
							return nil
						}
						action = value
					}
				}
			case 4:
				if kind == "Probe" {
					if t.Name.Space != disc || t.Name.Local != "Types" || probeTypes != "" {
						return nil
					}
					if dec.DecodeElement(&probeTypes, &t) != nil || !matches(stack, probeTypes) {
						return nil
					}
					stack = stack[:3]
				} else if kind == "Resolve" && t.Name != (xml.Name{Space: addr, Local: "EndpointReference"}) {
					return nil
				}
			case 5:
				if kind == "Resolve" {
					if t.Name != (xml.Name{Space: addr, Local: "Address"}) || target != "" || dec.DecodeElement(&target, &t) != nil {
						return nil
					}
					stack = stack[:4]
				}
			}
		case xml.EndElement:
			stack = stack[:len(stack)-1]
		case xml.CharData:
			if len(bytes.TrimSpace(t)) != 0 && (len(stack) < 3 || body) {
				return nil
			}
		case xml.Directive:
			return nil
		}
	}
	if !body || id == "" {
		return nil
	}
	if httpGet {
		if action == transfer+"/Get" && kind == "" {
			return e.metadata(id)
		}
	} else if action == disc+"/"+kind {
		if kind == "Probe" || kind == "Resolve" && strings.EqualFold(strings.TrimSpace(target), e.id) {
			return e.discovery(kind+"Match", id)
		}
	}
	return nil
}
func matches(stack []xml.StartElement, types string) bool {
	ns := map[string]string{}
	for _, el := range stack {
		for _, a := range el.Attr {
			if a.Name.Space == "xmlns" {
				ns[a.Name.Local] = a.Value
			} else if a.Name.Space == "" && a.Name.Local == "xmlns" {
				ns[""] = a.Value
			}
		}
	}
	for _, q := range strings.Fields(types) {
		prefix, name, ok := strings.Cut(q, ":")
		if !ok {
			prefix, name = "", q
		}
		if !(ns[prefix] == device && name == "Device" || ns[prefix] == pub && name == "Computer") {
			return false
		}
	}
	return true
}
