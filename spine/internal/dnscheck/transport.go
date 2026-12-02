package dnscheck

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

const maxMessage = 65535

func newID() uint16 {
	var raw [2]byte
	_, _ = rand.Read(raw[:])
	return binary.BigEndian.Uint16(raw[:])
}

// lookupServer asks one DNS server (host or host:port) for the A records of name over UDP, and again over TCP when
// the answer is truncated.
func lookupServer(ctx context.Context, server, name string) Answer {
	address := server
	if _, _, err := net.SplitHostPort(server); err != nil {
		address = net.JoinHostPort(server, "53")
	}
	id := newID()
	query, err := buildQuery(id, name)
	if err != nil {
		return Answer{Error: "invalid-name"}
	}
	reply, err := exchangeUDP(ctx, address, id, query)
	if err == nil {
		// TC set: ask over TCP, also when the cut reply does not parse.
		if len(reply) >= 4 && reply[2]&0x02 != 0 {
			reply, err = exchangeTCP(ctx, address, query)
		}
	}
	if err != nil {
		return Answer{Error: transportError(err)}
	}
	return answerFrom(id, reply)
}

func answerFrom(id uint16, reply []byte) Answer {
	parsed, err := parseResponse(id, reply)
	if err != nil {
		return Answer{Error: "malformed"}
	}
	answer := Answer{Rcode: rcodeName(parsed.rcode), Addresses: []string{}}
	for _, ip := range parsed.addresses {
		answer.Addresses = append(answer.Addresses, ip.String())
	}
	return answer
}

func transportError(err error) string {
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
		return "timeout"
	}
	return "unreachable"
}

func exchangeUDP(ctx context.Context, address string, id uint16, query []byte) ([]byte, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "udp", address)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	if _, err := conn.Write(query); err != nil {
		return nil, err
	}
	buffer := make([]byte, maxMessage)
	for {
		n, err := conn.Read(buffer)
		if err != nil {
			return nil, err
		}
		// A datagram for another query (a late answer to an earlier one) is skipped.
		if n >= 2 && binary.BigEndian.Uint16(buffer) == id {
			return append([]byte(nil), buffer[:n]...), nil
		}
	}
}

func exchangeTCP(ctx context.Context, address string, query []byte) ([]byte, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	framed := make([]byte, 2, 2+len(query))
	binary.BigEndian.PutUint16(framed, uint16(len(query)))
	if _, err := conn.Write(append(framed, query...)); err != nil {
		return nil, err
	}
	var length [2]byte
	if _, err := io.ReadFull(conn, length[:]); err != nil {
		return nil, err
	}
	reply := make([]byte, binary.BigEndian.Uint16(length[:]))
	if _, err := io.ReadFull(conn, reply); err != nil {
		return nil, err
	}
	return reply, nil
}

// lookupDoH asks a DNS-over-HTTPS endpoint (RFC 8484). The router cannot rewrite or drop this answer: it is the
// public answer as the internet sees it.
func lookupDoH(ctx context.Context, client *http.Client, endpoint, name string) Answer {
	// RFC 8484 asks for ID 0 so that answers can be cached.
	query, err := buildQuery(0, name)
	if err != nil {
		return Answer{Error: "invalid-name"}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(query))
	if err != nil {
		return Answer{Error: "unreachable"}
	}
	request.Header.Set("Content-Type", "application/dns-message")
	request.Header.Set("Accept", "application/dns-message")
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	reply, err := client.Do(request)
	if err != nil {
		return Answer{Error: transportError(err)}
	}
	defer reply.Body.Close()
	if reply.StatusCode != http.StatusOK {
		return Answer{Error: fmt.Sprintf("http-%d", reply.StatusCode)}
	}
	body, err := io.ReadAll(io.LimitReader(reply.Body, maxMessage+1))
	if err != nil {
		return Answer{Error: transportError(err)}
	}
	if len(body) > maxMessage {
		return Answer{Error: "malformed"}
	}
	return answerFrom(0, body)
}
