package apptools

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/youeye-platform/YouEye/api/internal/auth"
)

// App is one app the person's grant reaches, as YouEye ID's agents.apps answers it.
type App struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Access is the grant's for this app: auth.AppRead or auth.AppChange.
	Access string     `json:"access"`
	URL    string     `json:"url"`
	Auth   AppAuth    `json:"auth"`
	Tools  []ToolSpec `json:"tools"`
	MCP    *AppMCP    `json:"mcp"`
	// Token is an access token for the app's own sign-in, only when asked for (Query.Token) and the app's keys come
	// from YouEye ID (provision identity). Never logged.
	Token string `json:"token"`
}

// AppAuth is how the app takes a person's key.
type AppAuth struct {
	// ID names the app's key kind; a vault entry is for one ID.
	ID string `json:"id"`
	// Scheme is bearer, token, basic or header:<Name>.
	Scheme string `json:"scheme"`
	// Provision is setup or manual (the key is in the vault) or identity (YouEye ID signs a token).
	Provision string `json:"provision"`
}

// AppMCP is the app's own MCP server.
type AppMCP struct {
	URL string `json:"url"`
}

// ToolSpec is one tool of the app's manifest (api.tools).
type ToolSpec struct {
	Name        string                     `json:"name"`
	Description string                     `json:"description"`
	Access      string                     `json:"access"`
	Method      string                     `json:"method"`
	Path        string                     `json:"path"`
	Query       map[string]string          `json:"query"`
	Body        map[string]json.RawMessage `json:"body"`
	Input       map[string]Input           `json:"input"`
}

// Input is one value the agent fills in.
type Input struct {
	// Type is string, integer, number or boolean.
	Type string `json:"type"`
	// In is path, query or body.
	In          string `json:"in"`
	Description string `json:"description"`
	Required    bool   `json:"required"`
}

// Query narrows an agents.apps call.
type Query struct {
	// App asks for this one app only.
	App string
	// Token asks for an access token for apps whose keys come from YouEye ID.
	Token bool
}

// Catalog answers which apps a caller's grant reaches now, with their tools.
type Catalog interface {
	Apps(ctx context.Context, caller *auth.Caller, query Query) ([]App, error)
}

// Operator runs one of YouEye ID's internal operations (auth.Identity does).
type Operator interface {
	Call(ctx context.Context, operation string, out any, args ...any) error
}

// IdentityCatalog is YouEye ID's agents.apps. YouEye ID checks the credential again and answers only the apps the
// grant holds and the person may use now.
type IdentityCatalog struct {
	Identity Operator
	// Resource is this box's https://<domain>/mcp.
	Resource func(ctx context.Context) (string, error)
}

// Apps asks YouEye ID. A credential that is no longer valid reaches no apps.
func (c IdentityCatalog) Apps(ctx context.Context, caller *auth.Caller, query Query) ([]App, error) {
	if caller == nil || caller.Credential == "" {
		return nil, nil
	}
	if c.Identity == nil || c.Resource == nil {
		return nil, errors.New("the app catalog is not set up")
	}
	resource, err := c.Resource(ctx)
	if err != nil {
		return nil, err
	}
	args := map[string]any{"credential": caller.Credential, "resource": resource}
	if query.App != "" {
		args["app"] = query.App
	}
	if query.Token {
		args["token"] = true
	}
	var out *struct {
		Apps []App `json:"apps"`
	}
	if err := c.Identity.Call(ctx, "agents.apps", &out, args); err != nil {
		return nil, err
	}
	if out == nil {
		return nil, nil
	}
	return out.Apps, nil
}
