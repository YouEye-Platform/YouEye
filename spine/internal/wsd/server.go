package wsd

import (
	"context"
	"fmt"
	"golang.org/x/sys/unix"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"syscall"
	"time"
)

var multicast = &net.UDPAddr{IP: net.IPv4(239, 255, 255, 250), Port: 3702}

// Both sockets are bound to the LAN device. Merely joining the multicast
// group there would still allow traffic arriving on a container bridge.
func Start(iface, ip, name string) (func(), error) {
	machine, err := os.ReadFile("/etc/machine-id")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(machine)) == "" {
		return nil, fmt.Errorf("missing machine id")
	}
	e := newEndpoint(string(machine), name, ip)
	var local [4]byte
	copy(local[:], net.ParseIP(ip).To4())
	lc := net.ListenConfig{Control: func(network, address string, c syscall.RawConn) error {
		var sockErr error
		err := c.Control(func(fd uintptr) {
			s := int(fd)
			sockErr = unix.BindToDevice(s, iface)
			if sockErr == nil && strings.HasPrefix(network, "udp") {
				if sockErr = unix.SetsockoptInet4Addr(s, unix.IPPROTO_IP, unix.IP_MULTICAST_IF, local); sockErr == nil {
					sockErr = unix.SetsockoptIPMreq(s, unix.IPPROTO_IP, unix.IP_ADD_MEMBERSHIP, &unix.IPMreq{Multiaddr: [4]byte{239, 255, 255, 250}, Interface: local})
				}
			}
		})
		if err != nil {
			return err
		}
		return sockErr
	}}
	udp, err := lc.ListenPacket(context.Background(), "udp4", ":3702")
	if err != nil {
		return nil, err
	}
	tcp, err := lc.Listen(context.Background(), "tcp4", ip+":5357")
	if err != nil {
		udp.Close()
		return nil, err
	}
	server := &http.Server{Handler: http.HandlerFunc(e.serve), ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: maxPacket}
	go server.Serve(tcp)
	go func() {
		buf := make([]byte, maxPacket+1)
		for {
			n, peer, err := udp.ReadFrom(buf)
			if err != nil {
				return
			}
			if answer := e.reply(buf[:n], false); answer != nil {
				udp.WriteTo(answer, peer)
			}
		}
	}()
	if _, err = udp.WriteTo(e.discovery("Hello", ""), multicast); err != nil {
		server.Close()
		udp.Close()
		return nil, err
	}
	return func() { udp.WriteTo(e.discovery("Bye", ""), multicast); udp.Close(); server.Close() }, nil
}

func (e *endpoint) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/"+strings.TrimPrefix(e.id, "urn:uuid:") {
		http.NotFound(w, r)
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxPacket))
	if err == nil {
		if answer := e.reply(data, true); answer != nil {
			w.Header().Set("Content-Type", `application/soap+xml; charset=utf-8`)
			w.Write(answer)
			return
		}
	}
	w.WriteHeader(http.StatusBadRequest)
}
