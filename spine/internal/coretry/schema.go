package coretry

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// SchemaClient runs a part's schema step through the Control Panel, as a System update's apply step does: it reads
// the part's state for the marker its folder holds, starts the step when it is pending and waits until it is
// completed. The Control Panel answers for the dashboard too (/api/appliance/core-ui).
type SchemaClient struct {
	// BaseURL is the Control Panel on its localhost port (http://127.0.0.1:3000).
	BaseURL string
	// Token is the CLI's token.
	Token func() (string, error)
	// Limit bounds the whole step (a part that is still starting answers 503 until it is up); Poll is the wait between
	// readings.
	Limit, Poll time.Duration
	Client      *http.Client
}

type schemaState struct {
	marker
	Managed bool   `json:"managed"`
	State   string `json:"state"`
}

func (c SchemaClient) path(role string) (string, error) {
	switch role {
	case "cp":
		return "/api/appliance/core-component", nil
	case "ui":
		return "/api/appliance/core-ui", nil
	}
	return "", fmt.Errorf("unknown role %q", role)
}

// Run implements Runner.Schema.
func (c SchemaClient) Run(ctx context.Context, role string) error {
	path, err := c.path(role)
	if err != nil {
		return err
	}
	token, err := c.Token()
	if err != nil {
		return fmt.Errorf("the CLI's token: %w", err)
	}
	limit, poll, client := c.Limit, c.Poll, c.Client
	if limit <= 0 {
		limit = 10 * time.Minute
	}
	if poll <= 0 {
		poll = 2 * time.Second
	}
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	posted := false
	last := "no answer"
	for {
		state, status, err := c.call(ctx, client, http.MethodGet, path, token, nil)
		switch {
		case err != nil:
			last = err.Error()
		case status == http.StatusOK && !state.Managed:
			return nil
		case status == http.StatusOK:
			switch state.State {
			case "completed":
				return nil
			case "unknown":
				return fmt.Errorf("the %s schema step ended unknown (it is never run again for this image)", role)
			case "pending":
				if posted {
					break
				}
				posted = true
				body, err := json.Marshal(state.marker)
				if err != nil {
					return err
				}
				answer, status, err := c.call(ctx, client, http.MethodPost, path, token, body)
				if err != nil {
					return fmt.Errorf("start the %s schema step: %w", role, err)
				}
				if status != http.StatusOK {
					return fmt.Errorf("the %s schema step was refused (HTTP %d)", role, status)
				}
				if answer.State == "completed" {
					return nil
				}
			}
			last = "state " + state.State
		default:
			last = fmt.Sprintf("HTTP %d", status)
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("the %s schema step did not complete within %s (last: %s)", role, limit, last)
		case <-time.After(poll):
		}
	}
}

func (c SchemaClient) call(ctx context.Context, client *http.Client, method, path, token string, body []byte) (schemaState, int, error) {
	var state schemaState
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimSuffix(c.BaseURL, "/")+path, reader)
	if err != nil {
		return state, 0, err
	}
	req.Header.Set("X-CLI-Token", token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return state, 0, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 16385))
	if err != nil {
		return state, resp.StatusCode, err
	}
	if resp.StatusCode != http.StatusOK {
		return state, resp.StatusCode, nil
	}
	if len(raw) > 16384 || json.Unmarshal(raw, &state) != nil {
		return state, resp.StatusCode, fmt.Errorf("unreadable answer from %s", path)
	}
	return state, resp.StatusCode, nil
}
