package dnscheck

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const boxIP = "192.168.1.10"

// reply builds a response to query with these A records (rcode 0) or this rcode.
func reply(t *testing.T, query []byte, rcode int, truncated bool, addresses ...string) []byte {
	t.Helper()
	if len(query) < 12 {
		t.Fatal("short query")
	}
	questionEnd, err := skipName(query, 12)
	if err != nil {
		t.Fatal(err)
	}
	questionEnd += 4
	message := append([]byte(nil), query[:questionEnd]...)
	message[2] = 0x81 // QR, RD
	if truncated {
		message[2] |= 0x02
	}
	message[3] = 0x80 | byte(rcode) // RA
	binary.BigEndian.PutUint16(message[6:], uint16(len(addresses)))
	binary.BigEndian.PutUint16(message[8:], 0)
	binary.BigEndian.PutUint16(message[10:], 0)
	for _, address := range addresses {
		ip := net.ParseIP(address).To4()
		// A compressed owner name pointing at the question, type A, class IN, TTL 60.
		message = append(message, 0xc0, 12, 0, typeA, 0, classIN, 0, 0, 0, 60, 0, 4)
		message = append(message, ip...)
	}
	return message
}

func questionName(t *testing.T, query []byte) string {
	t.Helper()
	var labels []string
	for offset := 12; query[offset] != 0; offset += 1 + int(query[offset]) {
		labels = append(labels, string(query[offset+1:offset+1+int(query[offset])]))
	}
	return strings.Join(labels, ".")
}

func TestQueryAndResponseRoundTrip(t *testing.T) {
	query, err := buildQuery(0x1234, "Sandy-Spring.example.test.")
	if err != nil {
		t.Fatal(err)
	}
	if got := questionName(t, query); got != "sandy-spring.example.test" {
		t.Fatalf("question = %q", got)
	}
	if query[2] != 0x01 || binary.BigEndian.Uint16(query[4:]) != 1 {
		t.Fatalf("header = % x", query[:12])
	}
	// A CNAME before the A record: its data is skipped, the A record read.
	message := reply(t, query, 0, false)
	binary.BigEndian.PutUint16(message[6:], 2)
	message = append(message, 0xc0, 12, 0, 5, 0, classIN, 0, 0, 0, 60, 0, 2, 0xc0, 12)
	message = append(message, 0xc0, 12, 0, typeA, 0, classIN, 0, 0, 0, 60, 0, 4, 192, 168, 1, 10)
	parsed, err := parseResponse(0x1234, message)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.rcode != 0 || len(parsed.addresses) != 1 || parsed.addresses[0].String() != boxIP {
		t.Fatalf("parsed = %+v", parsed)
	}
}

func TestParseResponseRefusesMalformed(t *testing.T) {
	query, _ := buildQuery(7, "box.example.test")
	good := reply(t, query, 0, false, boxIP)
	cases := map[string][]byte{
		"short":       good[:8],
		"other id":    append([]byte{0, 8}, good[2:]...),
		"not reply":   append(append([]byte(nil), good[:2]...), append([]byte{0x01}, good[3:]...)...),
		"cut answer":  good[:len(good)-2],
		"bad label":   append(append(append([]byte(nil), good[:12]...), 0x80), good[13:]...),
		"loop labels": append(append([]byte(nil), good[:12]...), bytes.Repeat([]byte{1, 'a'}, 200)...),
	}
	for name, message := range cases {
		if _, err := parseResponse(7, message); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
	if _, err := buildQuery(1, "bad name.example"); err == nil {
		t.Error("a name with a space was accepted")
	}
	if _, err := buildQuery(1, strings.Repeat("a", 64)+".example"); err == nil {
		t.Error("a 64-byte label was accepted")
	}
}

// fakeServer answers on UDP and TCP on 127.0.0.1 like a home router: answer(name) gives the rcode and addresses.
type fakeServer struct {
	address  string
	truncate bool
	// cut: the truncated reply also stops in the middle of a record.
	cut     atomic.Bool
	udpHits atomic.Int32
	tcpHits atomic.Int32
}

func startFakeServer(t *testing.T, truncate bool, answer func(name string) (int, []string)) *fakeServer {
	t.Helper()
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tcp, err := net.Listen("tcp", udp.LocalAddr().String())
	if err != nil {
		udp.Close()
		t.Skipf("no TCP on the UDP port: %v", err)
	}
	server := &fakeServer{address: udp.LocalAddr().String(), truncate: truncate}
	t.Cleanup(func() { udp.Close(); tcp.Close() })
	go func() {
		buffer := make([]byte, 512)
		for {
			n, from, err := udp.ReadFrom(buffer)
			if err != nil {
				return
			}
			server.udpHits.Add(1)
			query := append([]byte(nil), buffer[:n]...)
			rcode, addresses := answer(questionName(t, query))
			if server.truncate {
				message := reply(t, query, rcode, true)
				if server.cut.Load() {
					message = reply(t, query, rcode, true, addresses...)
					message = message[:len(message)-2]
				}
				_, _ = udp.WriteTo(message, from)
				continue
			}
			// A stray datagram for another query first: the client must skip it.
			stray := reply(t, query, 0, false, "203.0.113.99")
			stray[0] ^= 0xff
			_, _ = udp.WriteTo(stray, from)
			_, _ = udp.WriteTo(reply(t, query, rcode, false, addresses...), from)
		}
	}()
	go func() {
		for {
			conn, err := tcp.Accept()
			if err != nil {
				return
			}
			server.tcpHits.Add(1)
			go func(conn net.Conn) {
				defer conn.Close()
				var length [2]byte
				if _, err := io.ReadFull(conn, length[:]); err != nil {
					return
				}
				query := make([]byte, binary.BigEndian.Uint16(length[:]))
				if _, err := io.ReadFull(conn, query); err != nil {
					return
				}
				rcode, addresses := answer(questionName(t, query))
				message := reply(t, query, rcode, false, addresses...)
				framed := binary.BigEndian.AppendUint16(nil, uint16(len(message)))
				_, _ = conn.Write(append(framed, message...))
			}(conn)
		}
	}()
	return server
}

// rebindingRouter is dnsmasq with --stop-dns-rebind: a private upstream answer becomes an empty one.
func rebindingRouter(name string) (int, []string) {
	if strings.HasSuffix(name, "box.example.test") {
		return 3, nil
	}
	return 0, []string{"203.0.113.7"}
}

func plainRouter(name string) (int, []string) {
	if strings.HasSuffix(name, "box.example.test") {
		return 0, []string{boxIP}
	}
	return 3, nil
}

func TestLookupServerOverUDP(t *testing.T) {
	server := startFakeServer(t, false, plainRouter)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	answer := lookupServer(ctx, server.address, "box.example.test")
	if answer.Error != "" || answer.Rcode != "noerror" || !reflect.DeepEqual(answer.Addresses, []string{boxIP}) {
		t.Fatalf("answer = %+v", answer)
	}
	answer = lookupServer(ctx, server.address, "other.example.test")
	if answer.Rcode != "nxdomain" || len(answer.Addresses) != 0 || answer.Error != "" {
		t.Fatalf("nxdomain answer = %+v", answer)
	}
	if server.tcpHits.Load() != 0 {
		t.Fatal("TCP used without truncation")
	}
}

func TestLookupServerRetriesTruncatedOverTCP(t *testing.T) {
	server := startFakeServer(t, true, plainRouter)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	answer := lookupServer(ctx, server.address, "box.example.test")
	if !reflect.DeepEqual(answer.Addresses, []string{boxIP}) || server.tcpHits.Load() != 1 {
		t.Fatalf("answer = %+v, tcp = %d", answer, server.tcpHits.Load())
	}
}

func TestLookupServerRetriesACutReplyOverTCP(t *testing.T) {
	server := startFakeServer(t, true, plainRouter)
	server.cut.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	answer := lookupServer(ctx, server.address, "box.example.test")
	if !reflect.DeepEqual(answer.Addresses, []string{boxIP}) || server.tcpHits.Load() != 1 {
		t.Fatalf("answer = %+v, tcp = %d", answer, server.tcpHits.Load())
	}
}

func TestLookupServerTimesOut(t *testing.T) {
	silent, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if answer := lookupServer(ctx, silent.LocalAddr().String(), "box.example.test"); answer.Error != "timeout" {
		t.Fatalf("answer = %+v", answer)
	}
}

func TestLookupDoH(t *testing.T) {
	var contentType, accept string
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		contentType, accept = r.Header.Get("Content-Type"), r.Header.Get("Accept")
		query, _ := io.ReadAll(r.Body)
		if binary.BigEndian.Uint16(query) != 0 {
			http.Error(w, "id", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(reply(t, query, 0, false, boxIP))
	}))
	defer server.Close()
	ctx := context.Background()
	answer := lookupDoH(ctx, server.Client(), server.URL+"/dns-query", "box.example.test")
	if answer.Error != "" || !reflect.DeepEqual(answer.Addresses, []string{boxIP}) {
		t.Fatalf("answer = %+v", answer)
	}
	if contentType != "application/dns-message" || accept != "application/dns-message" {
		t.Fatalf("headers = %q %q", contentType, accept)
	}
	// An untrusted certificate is a failed source, never an answer.
	if answer := lookupDoH(ctx, &http.Client{Timeout: time.Second}, server.URL+"/dns-query", "box.example.test"); answer.Error == "" {
		t.Fatalf("untrusted DoH answered: %+v", answer)
	}
}

func TestPublicLookupFallsBackToPlainDNS(t *testing.T) {
	failing := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "no", http.StatusBadGateway)
	}))
	defer failing.Close()
	server := startFakeServer(t, false, plainRouter)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	answer := PublicLookup(ctx, failing.Client(), []string{failing.URL + "/dns-query"}, []string{server.address}, "box.example.test")
	if answer.Source != server.address || !reflect.DeepEqual(answer.Addresses, []string{boxIP}) {
		t.Fatalf("answer = %+v", answer)
	}
	answer = PublicLookup(ctx, failing.Client(), []string{failing.URL + "/dns-query"}, nil, "box.example.test")
	if answer.Error != "http-502" {
		t.Fatalf("answer = %+v", answer)
	}
}

func TestPublicLookupWhenHTTPSIsDroppedSilently(t *testing.T) {
	// Endpoints that never answer (a firewall that drops port 443) must leave time for plain DNS.
	release := make(chan struct{})
	hanging := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer hanging.Close()
	defer close(release)
	server := startFakeServer(t, false, plainRouter)
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	started := time.Now()
	endpoint := hanging.URL + "/dns-query"
	answer := PublicLookup(ctx, hanging.Client(), []string{endpoint, endpoint}, []string{server.address}, "box.example.test")
	if answer.Source != server.address || !reflect.DeepEqual(answer.Addresses, []string{boxIP}) {
		t.Fatalf("answer = %+v", answer)
	}
	if elapsed := time.Since(started); elapsed > 1800*time.Millisecond { // within the budget, not after it
		t.Fatalf("took %v", elapsed)
	}
}

func TestClassify(t *testing.T) {
	published := PublicAnswer{Source: "doh", Answer: Answer{Rcode: "noerror", Addresses: []string{boxIP}}}
	missing := PublicAnswer{Source: "doh", Answer: Answer{Rcode: "nxdomain", Addresses: []string{}}}
	unknown := PublicAnswer{Answer: Answer{Error: "timeout"}}
	publicIP := PublicAnswer{Answer: Answer{Rcode: "noerror", Addresses: []string{"203.0.113.7"}}}
	cases := []struct {
		name     string
		local    Answer
		public   PublicAnswer
		expected string
		want     Result
	}{
		{"answers with the box", Answer{Rcode: "noerror", Addresses: []string{boxIP}}, published, boxIP, OK},
		{"nxdomain for a private record", Answer{Rcode: "nxdomain"}, published, boxIP, PrivateAnswerDropped},
		{"empty noerror for a private record", Answer{Rcode: "noerror"}, published, boxIP, PrivateAnswerDropped},
		{"refused for a private record", Answer{Rcode: "refused"}, published, boxIP, PrivateAnswerDropped},
		{"record missing everywhere", Answer{Rcode: "nxdomain"}, missing, boxIP, NoAnswer},
		{"public answer unknown", Answer{Rcode: "nxdomain"}, unknown, boxIP, NoAnswer},
		{"public record is not private", Answer{Rcode: "nxdomain"}, publicIP, boxIP, NoAnswer},
		{"another address", Answer{Rcode: "noerror", Addresses: []string{"192.168.1.99"}}, published, boxIP, WrongAddress},
		{"resolver silent", Answer{Error: "timeout"}, published, boxIP, Unavailable},
		{"no expected, same as public", Answer{Rcode: "noerror", Addresses: []string{boxIP}}, published, "", OK},
		{"no expected, differs from public", Answer{Rcode: "noerror", Addresses: []string{"192.168.1.99"}}, published, "", WrongAddress},
		{"stale private record everywhere", Answer{Rcode: "noerror", Addresses: []string{"192.168.1.99"}}, PublicAnswer{Answer: Answer{Addresses: []string{"192.168.1.99"}}}, boxIP, WrongAddress},
		{"domain on the router's public address", Answer{Rcode: "noerror", Addresses: []string{"203.0.113.7"}}, publicIP, boxIP, OK},
		{"router rewrites a public record", Answer{Rcode: "noerror", Addresses: []string{"203.0.113.8"}}, publicIP, boxIP, WrongAddress},
		{"no expected, no public answer", Answer{Rcode: "noerror", Addresses: []string{"192.168.1.99"}}, unknown, "", OK},
		{"upstream failed (servfail)", Answer{Rcode: "servfail"}, published, boxIP, Unavailable},
		{"blocked with 0.0.0.0", Answer{Rcode: "noerror", Addresses: []string{"0.0.0.0"}}, published, boxIP, PrivateAnswerDropped},
		{"blocked with a loopback address", Answer{Rcode: "noerror", Addresses: []string{"127.0.0.1"}}, published, boxIP, PrivateAnswerDropped},
		{"shared address space dropped", Answer{Rcode: "nxdomain"}, PublicAnswer{Answer: Answer{Addresses: []string{"100.64.1.2"}}}, "100.64.1.2", PrivateAnswerDropped},
	}
	for _, test := range cases {
		if got := Classify(test.local, test.public, test.expected); got != test.want {
			t.Errorf("%s: %s, want %s", test.name, got, test.want)
		}
	}
}

func TestRunAgainstFakeRouters(t *testing.T) {
	rebinding := startFakeServer(t, false, rebindingRouter)
	plain := startFakeServer(t, false, plainRouter)
	public := func(ctx context.Context, name string) PublicAnswer {
		return PublicAnswer{Source: "public", Answer: Answer{Rcode: "noerror", Addresses: []string{boxIP}}}
	}
	run := func(servers ...string) Report {
		checker := &Checker{
			Resolvers: func() ([]string, error) { return servers, nil },
			Lookup:    lookupServer,
			Public:    public,
			Now:       func() time.Time { return time.Date(2026, 11, 30, 1, 2, 3, 0, time.UTC) },
			Timeout:   time.Second,
		}
		return checker.Run(context.Background(), "box.example.test", Names("box.example.test", "control"), boxIP)
	}

	report := run(rebinding.address)
	if report.Result != PrivateAnswerDropped || report.Schema != Schema || report.CheckedAt != "2026-11-30T01:02:03Z" {
		t.Fatalf("rebinding report = %+v", report)
	}
	if len(report.Names) != 2 || report.Names[1].Name != "control.box.example.test" || report.Names[1].Resolvers[0].Rcode != "nxdomain" {
		t.Fatalf("names = %+v", report.Names)
	}

	if report := run(plain.address); report.Result != OK || report.Names[0].Resolvers[0].Result != OK {
		t.Fatalf("plain report = %+v", report)
	}
	// One of two resolvers drops the answer: devices that use it fail, so that is the finding.
	report = run(plain.address, rebinding.address)
	if report.Result != PrivateAnswerDropped || report.Names[0].Resolvers[0].Result != OK || report.Names[0].Resolvers[1].Result != PrivateAnswerDropped {
		t.Fatalf("mixed report = %+v", report)
	}
}

func TestRunAsksADroppedAnswerAgain(t *testing.T) {
	var mu sync.Mutex
	asked := map[string]int{}
	checker := &Checker{
		Resolvers: func() ([]string, error) { return []string{"192.168.1.1"}, nil },
		// The first answer is lost upstream, the second is the router's real one.
		Lookup: func(_ context.Context, _ string, name string) Answer {
			mu.Lock()
			defer mu.Unlock()
			asked[name]++
			if asked[name] == 1 {
				return Answer{Rcode: "nxdomain"}
			}
			return Answer{Rcode: "noerror", Addresses: []string{boxIP}}
		},
		Public: func(context.Context, string) PublicAnswer {
			return PublicAnswer{Source: "public", Answer: Answer{Rcode: "noerror", Addresses: []string{boxIP}}}
		},
		Timeout: time.Second,
	}
	report := checker.Run(context.Background(), "box.example.test", Names("box.example.test", "control"), boxIP)
	if report.Result != OK || report.Names[0].Resolvers[0].Rcode != "noerror" {
		t.Fatalf("report = %+v", report)
	}
	if asked["box.example.test"] != 2 || asked["control.box.example.test"] != 2 {
		t.Fatalf("asked = %v", asked)
	}
}

func TestRunWithoutDomainOrResolver(t *testing.T) {
	checker := &Checker{
		Resolvers: func() ([]string, error) { return nil, errors.New("no file") },
		Lookup:    func(context.Context, string, string) Answer { t.Fatal("lookup without a resolver"); return Answer{} },
		Public:    func(context.Context, string) PublicAnswer { return PublicAnswer{} },
	}
	if report := checker.Run(context.Background(), "", nil, boxIP); report.Result != Unavailable || report.Reason != ReasonNoDomain || report.CheckedAt == "" {
		t.Fatalf("no domain = %+v", report)
	}
	if report := checker.Run(context.Background(), "box.example.test", Names("box.example.test", "control"), boxIP); report.Result != Unavailable || report.Reason != ReasonNoResolver {
		t.Fatalf("no resolver = %+v", report)
	}
	if report := checker.Run(context.Background(), "bad domain", []string{"bad domain"}, boxIP); report.Reason != ReasonDomainNotChecked {
		t.Fatalf("bad name = %+v", report)
	}
	checker.Resolvers = func() ([]string, error) { return []string{"192.0.2.1"}, nil }
	checker.Lookup = func(context.Context, string, string) Answer { return Answer{Error: "timeout"} }
	if report := checker.Run(context.Background(), "box.example.test", []string{"box.example.test"}, boxIP); report.Result != Unavailable || report.Reason != ReasonResolverSilent {
		t.Fatalf("silent = %+v", report)
	}
}

func TestReadResolvers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	content := "# This is /run/systemd/resolve/resolv.conf\nnameserver 192.0.2.1\nnameserver 127.0.0.53\nnameserver 192.0.2.1\n" +
		"nameserver fe80::1%eth0\nsearch example.test\nnameserver bogus\nnameserver 192.0.2.2\nnameserver 192.0.2.3\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	servers, err := ReadResolvers(path)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"192.0.2.1", "fe80::1%eth0", "192.0.2.2"}; !reflect.DeepEqual(servers, want) {
		t.Fatalf("servers = %v, want %v", servers, want)
	}
	if _, err := ReadResolvers(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("a missing file gave resolvers")
	}
}

func TestNames(t *testing.T) {
	if got := Names(" Box.Example.Test. ", "control"); !reflect.DeepEqual(got, []string{"box.example.test", "control.box.example.test"}) {
		t.Fatalf("names = %v", got)
	}
	if got := Names("box.example.test", ""); !reflect.DeepEqual(got, []string{"box.example.test"}) {
		t.Fatalf("names = %v", got)
	}
	if got := Names("", "control"); got != nil {
		t.Fatalf("names = %v", got)
	}
}
