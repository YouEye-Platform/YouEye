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
	// Others also asks for the apps the person could give the caller but did not: id and name, Access empty. YouEye ID
	// answers them only to a grant that may see the person's apps (apps:read).
	Others bool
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

// Access is what a caller may use now, app by app.
type Access struct {
	// Given are the apps it may use, each with its access (auth.AppRead or auth.AppChange).
	Given []App
	// Others are the apps the person could give it but did not. Known only when OthersKnown: a grant without apps:read
	// must not learn of them.
	Others      []App
	OthersKnown bool
}

// Apps asks YouEye ID. A credential that is no longer valid reaches no apps.
func (c IdentityCatalog) Apps(ctx context.Context, caller *auth.Caller, query Query) ([]App, error) {
	answer, err := c.ask(ctx, caller, query)
	if answer == nil || err != nil {
		return nil, err
	}
	out := answer.Apps
	if answer.Others != nil {
		for _, other := range *answer.Others {
			out = append(out, App{ID: other.ID, Name: other.Name})
		}
	}
	return out, nil
}

// Access asks YouEye ID for all the caller may use and, where it may know, what it may not.
func (c IdentityCatalog) Access(ctx context.Context, caller *auth.Caller) (Access, error) {
	answer, err := c.ask(ctx, caller, Query{Others: true})
	if err != nil {
		return Access{}, err
	}
	if answer == nil {
		return Access{}, auth.ErrInvalid
	}
	var out Access
	for _, app := range answer.Apps {
		if access, ok := grantAccess(caller, app); ok {
			out.Given = append(out.Given, App{ID: app.ID, Name: app.Name, Access: access})
		}
	}
	if answer.Others != nil {
		out.Others, out.OthersKnown = *answer.Others, true
	}
	return out, nil
}

type catalogAnswer struct {
	Apps []App `json:"apps"`
	// Others is absent when not asked for, not allowed, or from a YouEye ID that does not know the question.
	Others *[]App `json:"others"`
}

// ask is agents.apps; nil when the credential reaches nothing (any more).
func (c IdentityCatalog) ask(ctx context.Context, caller *auth.Caller, query Query) (*catalogAnswer, error) {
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
	if query.Others {
		args["others"] = true
	}
	var out *catalogAnswer
	if err := c.Identity.Call(ctx, "agents.apps", &out, args); err != nil {
		return nil, err
	}
	return out, nil
}
