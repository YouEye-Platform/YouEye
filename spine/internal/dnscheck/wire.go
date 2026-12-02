package dnscheck

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"strings"
)

// The check needs one question (type A, class IN) and the A records of the answer, so it carries its own small
// DNS codec instead of a dependency. Names in answers may be compressed; they are skipped, never followed.

const (
	typeA   = 1
	classIN = 1
)

// Rcodes the report names; any other is "rcode-N".
var rcodeNames = map[int]string{0: "noerror", 1: "formerr", 2: "servfail", 3: "nxdomain", 4: "notimp", 5: "refused"}

func rcodeName(code int) string {
	if name, ok := rcodeNames[code]; ok {
		return name
	}
	return fmt.Sprintf("rcode-%d", code)
}

// validName accepts a DNS host name of letters, digits, '-' and '_' in labels of 1-63 bytes, 253 bytes at most.
func validName(name string) bool {
	name = strings.TrimSuffix(name, ".")
	if name == "" || len(name) > 253 {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if label == "" || len(label) > 63 {
			return false
		}
		for _, char := range label {
			if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '-' || char == '_') {
				return false
			}
		}
	}
	return true
}

// buildQuery returns a standard query with recursion desired for the A records of name.
func buildQuery(id uint16, name string) ([]byte, error) {
	if !validName(name) {
		return nil, fmt.Errorf("invalid DNS name %q", name)
	}
	message := make([]byte, 12, 12+len(name)+6)
	binary.BigEndian.PutUint16(message[0:], id)
	message[2] = 0x01 // RD
	binary.BigEndian.PutUint16(message[4:], 1)
	for _, label := range strings.Split(strings.TrimSuffix(name, "."), ".") {
		message = append(message, byte(len(label)))
		message = append(message, strings.ToLower(label)...)
	}
	message = append(message, 0, 0, typeA, 0, classIN)
	return message, nil
}

type response struct {
	rcode     int
	truncated bool
	addresses []net.IP
}

var errMalformed = errors.New("malformed DNS response")

// parseResponse reads the header and the A records of a response to the query with this id.
func parseResponse(id uint16, message []byte) (response, error) {
	if len(message) < 12 {
		return response{}, errMalformed
	}
	if binary.BigEndian.Uint16(message[0:]) != id {
		return response{}, errors.New("DNS response for another query")
	}
	if message[2]&0x80 == 0 {
		return response{}, errors.New("DNS message is not a response")
	}
	result := response{rcode: int(message[3] & 0x0f), truncated: message[2]&0x02 != 0}
	questions := int(binary.BigEndian.Uint16(message[4:]))
	answers := int(binary.BigEndian.Uint16(message[6:]))
	offset := 12
	for i := 0; i < questions; i++ {
		next, err := skipName(message, offset)
		if err != nil || next+4 > len(message) {
			return response{}, errMalformed
		}
		offset = next + 4
	}
	for i := 0; i < answers; i++ {
		next, err := skipName(message, offset)
		if err != nil || next+10 > len(message) {
			return response{}, errMalformed
		}
		recordType := binary.BigEndian.Uint16(message[next:])
		recordClass := binary.BigEndian.Uint16(message[next+2:])
		length := int(binary.BigEndian.Uint16(message[next+8:]))
		data := next + 10
		if data+length > len(message) {
			return response{}, errMalformed
		}
		if recordType == typeA && recordClass == classIN && length == 4 {
			result.addresses = append(result.addresses, net.IPv4(message[data], message[data+1], message[data+2], message[data+3]))
		}
		offset = data + length
	}
	return result, nil
}

// skipName returns the offset after the name at offset: a sequence of labels ending in a zero byte or a
// compression pointer.
func skipName(message []byte, offset int) (int, error) {
	for steps := 0; steps < 128; steps++ {
		if offset >= len(message) {
			return 0, errMalformed
		}
		length := int(message[offset])
		switch {
		case length == 0:
			return offset + 1, nil
		case length&0xc0 == 0xc0:
			if offset+2 > len(message) {
				return 0, errMalformed
			}
			return offset + 2, nil
		case length&0xc0 != 0:
			return 0, errMalformed
		default:
			offset += 1 + length
		}
	}
	return 0, errMalformed
}
