// Package admintools are the tools of an admin's AI agent that manages the box (scope box:manage): the catalog,
// installing, updating, starting and stopping apps, their status and redacted logs, the YouEye update, backups, the
// people, and app manifests an agent writes. youeye-api holds no Incus certificate, no Spine socket and no shell: each
// tool is one action of the Control Panel's agent door (POST /api/internal/agent-admin/<tool>), which checks youeye-api's
// key, its address, the agent's home-network address and the agent's own credential again, then runs the action as
// that admin would in Settings. Removing an app and updating YouEye only ask: they wait for the person to allow them
// on the box (check_request tells the outcome), and so does an install or update the Market would ask the person
// about (an app nobody checked, or one with setup files): the agent never answers those questions itself.
package admintools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// DoorPath is the Control Panel's agent door; the tool's name follows it.
const DoorPath = "/api/internal/agent-admin/"

// Headers the door reads.
const (
	CredentialHeader = "X-YouEye-Agent-Credential"
	ClientHeader     = "X-YouEye-Agent-Client"
)

// maxAnswer is the most a door answer may hold (logs of 500 lines in a few containers, a catalog page).
const maxAnswer = 4 << 20

// Door calls the Control Panel's agent door with youeye-api's key for it.
type Door struct {
	// Base is the Control Panel's address on the container network (http://<address>:3000).
	Base string
	// Token reads youeye-api's key for the door at each call (Spine renews it).
	Token func() (string, error)
	HTTP  *http.Client
}

// Answer is what the door answered one action: its result, or a request that waits for the person, and what the
// activity line says of it.
type Answer struct {
	Result   json.RawMessage `json:"result,omitempty"`
	Waiting  json.RawMessage `json:"waiting,omitempty"`
	Message  string          `json:"message,omitempty"`
	Activity struct {
		App    string `json:"app,omitempty"`
		Action string `json:"action,omitempty"`
		Detail string `json:"detail,omitempty"`
	} `json:"activity"`
}

// retryLater are the door's 5xx answers that are a refusal the agent may show (try again later), not a failure.
var retryLater = map[string]bool{"identity_unavailable": true, "door_not_ready": true, "unavailable": true, "queue_stopped": true}

// Refusal is the door's or the action's no: its HTTP status, a code and a line the agent may show.
type Refusal struct {
	Status  int
	Code    string
	Message string
}

func (r *Refusal) Error() string { return fmt.Sprintf("%s (%s)", r.Message, r.Code) }

// ErrNotConfigured is a youeye-api without the door's address (an older box's env file).
var ErrNotConfigured = errors.New("the Control Panel's agent door is not set up on this box")

// Call runs one action for the caller.
func (d Door) Call(ctx context.Context, caller *auth.Caller, action string, args json.RawMessage) (*Answer, error) {
	if d.Base == "" || d.Token == nil {
		return nil, ErrNotConfigured
	}
	token, err := d.Token()
	if err != nil {
		return nil, fmt.Errorf("the agent door's key: %w", err)
	}
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(d.Base, "/")+DoorPath+action, bytes.NewReader(args))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set(CredentialHeader, caller.Credential)
	request.Header.Set(ClientHeader, caller.Address)
	client := d.HTTP
	if client == nil {
		client = &http.Client{Timeout: 50 * time.Second}
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxAnswer {
		return nil, fmt.Errorf("the agent door's answer to %s is larger than %d bytes", action, maxAnswer)
	}
	if response.StatusCode != http.StatusOK {
		var refused struct {
			Error string `json:"error"`
			Code  string `json:"code"`
		}
		_ = json.Unmarshal(data, &refused)
		if response.StatusCode >= 500 && !retryLater[refused.Code] {
			return nil, fmt.Errorf("the agent door answered %s with %d: %s", action, response.StatusCode, refused.Error)
		}
		if refused.Error == "" {
			refused.Error = fmt.Sprintf("The box answered %d", response.StatusCode)
		}
		return nil, &Refusal{Status: response.StatusCode, Code: refused.Code, Message: refused.Error}
	}
	var answer Answer
	if err := json.Unmarshal(data, &answer); err != nil {
		return nil, fmt.Errorf("the agent door's answer to %s is not JSON: %w", action, err)
	}
	return &answer, nil
}

// Source is the tools as an mcp.Source.
type Source struct{ door Door }

// New makes the tools.
func New(door Door) Source { return Source{door: door} }

// Tools lists them; the server shows them only to a caller who holds box:manage (auth.Caller.Has).
func (s Source) Tools(context.Context, *mcp.Call) ([]mcp.Tool, error) {
	out := make([]mcp.Tool, 0, len(specs))
	for _, spec := range specs {
		out = append(out, mcp.Tool{
			Name: spec.name, Title: spec.title, Description: spec.description, InputSchema: json.RawMessage(spec.schema),
			Annotations: spec.annotations, Scope: auth.ScopeBoxManage, Handler: s.handler(spec.name),
		})
	}
	return out, nil
}

func (s Source) handler(name string) mcp.Handler {
	return func(ctx context.Context, call *mcp.Call, args json.RawMessage) (*mcp.Result, error) {
		answer, err := s.door.Call(ctx, call.Caller, name, args)
		var refusal *Refusal
		switch {
		case errors.As(err, &refusal):
			call.Note("", "", "refused: "+refusal.Message)
			result := mcp.Errorf("%s", refusal.Message+hint(refusal.Code))
			result.Refused = refusal.Status < 500
			return result, nil
		case errors.Is(err, ErrNotConfigured):
			return mcp.Errorf("This box cannot be managed by agents yet: update YouEye, then try again."), nil
		case err != nil:
			return nil, err
		}
		call.Note(answer.Activity.App, answer.Activity.Action, answer.Activity.Detail)
		if len(answer.Waiting) > 0 {
			var waiting any
			if err := json.Unmarshal(answer.Waiting, &waiting); err != nil {
				return nil, err
			}
			structured := map[string]any{"waiting_for_approval": true, "request": waiting, "message": answer.Message}
			// What the action did before it asked (try_app_manifest: the draft it saved and its warnings).
			if len(answer.Result) > 0 {
				var result any
				if err := json.Unmarshal(answer.Result, &result); err != nil {
					return nil, err
				}
				structured["result"] = result
			}
			raw, err := json.Marshal(structured)
			if err != nil {
				return nil, err
			}
			return &mcp.Result{Content: []mcp.Content{{Type: "text", Text: answer.Message}, {Type: "text", Text: string(raw)}},
				Structured: structured}, nil
		}
		var result any = map[string]any{}
		if len(answer.Result) > 0 {
			if err := json.Unmarshal(answer.Result, &result); err != nil {
				return nil, err
			}
		}
		// Structured content is an object (MCP); a list goes under "items".
		if _, isObject := result.(map[string]any); !isObject {
			result = map[string]any{"items": result}
		}
		return mcp.JSON(result)
	}
}

// hint is what the agent may do about a refusal.
func hint(code string) string {
	switch code {
	case "not_home_network":
		return " Connect from the home network to manage the box."
	case "admin_required", "scope_required":
		return " The person can allow it in Settings → Keys and access."
	case "identity_unavailable", "unavailable", "door_not_ready", "queue_stopped", "operation_in_progress", "box_starting":
		return " Try again in a moment."
	case "app_changed":
		return " Ask again: the person allows what they are shown."
	}
	return ""
}
