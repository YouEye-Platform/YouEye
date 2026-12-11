package corepart

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// API is the part of Incus' REST API the core parts use.
type API interface {
	// Get reads path into into; found is false on 404.
	Get(ctx context.Context, path string, into any) (found bool, err error)
	// Do sends a change and waits for the operation it starts, if any.
	Do(ctx context.Context, method, path string, body any) error
}

// ErrNotFound is a change aimed at something Incus does not have.
var ErrNotFound = errors.New("not found")

// SocketAPI is Incus on the host's unix socket.
type SocketAPI struct {
	Socket string
	client *http.Client
}

// NewSocketAPI is the host's Incus.
func NewSocketAPI() *SocketAPI {
	api := &SocketAPI{Socket: "/var/lib/incus/unix.socket"}
	api.client = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", api.Socket)
	}}}
	return api
}

type response struct {
	Type      string          `json:"type"`
	Status    string          `json:"status"`
	ErrorCode int             `json:"error_code"`
	Error     string          `json:"error"`
	Operation string          `json:"operation"`
	Metadata  json.RawMessage `json:"metadata"`
}

func (a *SocketAPI) call(ctx context.Context, method, path string, body any) (response, int, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return response{}, 0, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://incus"+path, reader)
	if err != nil {
		return response{}, 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.client.Do(req)
	if err != nil {
		return response{}, 0, fmt.Errorf("incus %s %s: %w", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return response{}, resp.StatusCode, err
	}
	var parsed response
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return response{}, resp.StatusCode, fmt.Errorf("incus %s %s: unreadable answer (HTTP %d)", method, path, resp.StatusCode)
	}
	if parsed.Type == "error" || resp.StatusCode >= 400 {
		if resp.StatusCode == http.StatusNotFound || parsed.ErrorCode == http.StatusNotFound {
			return parsed, http.StatusNotFound, fmt.Errorf("incus %s %s: %w: %s", method, path, ErrNotFound, parsed.Error)
		}
		return parsed, resp.StatusCode, fmt.Errorf("incus %s %s: %s", method, path, strings.TrimSpace(parsed.Error))
	}
	return parsed, resp.StatusCode, nil
}

// Get implements API.
func (a *SocketAPI) Get(ctx context.Context, path string, into any) (bool, error) {
	parsed, status, err := a.call(ctx, http.MethodGet, path, nil)
	if status == http.StatusNotFound {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if into != nil {
		if err := json.Unmarshal(parsed.Metadata, into); err != nil {
			return true, fmt.Errorf("incus GET %s: %w", path, err)
		}
	}
	return true, nil
}

// Do implements API.
func (a *SocketAPI) Do(ctx context.Context, method, path string, body any) error {
	parsed, _, err := a.call(ctx, method, path, body)
	if err != nil {
		return err
	}
	if parsed.Type != "async" || parsed.Operation == "" {
		return nil
	}
	op, _, err := a.call(ctx, http.MethodGet, parsed.Operation+"/wait?timeout=600", nil)
	if err != nil {
		return err
	}
	var meta struct {
		Status string `json:"status"`
		Err    string `json:"err"`
	}
	if err := json.Unmarshal(op.Metadata, &meta); err != nil {
		return fmt.Errorf("incus %s %s: unreadable operation", method, path)
	}
	if meta.Status != "Success" {
		if meta.Err == "" {
			meta.Err = meta.Status
		}
		return fmt.Errorf("incus %s %s: %s", method, path, meta.Err)
	}
	return nil
}
