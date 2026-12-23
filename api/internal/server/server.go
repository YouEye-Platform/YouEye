// Package server is youeye-api's HTTP side: /mcp, and the OAuth protected-resource metadata that tells an agent
// where to sign in. Caddy sends these paths of the box's apex here, and only on a box with a YouEye Name.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// MetadataPath is the protected-resource metadata of /mcp (RFC 9728: the well-known path with the resource's path
// after it). The bare well-known path answers the same.
const (
	MCPPath      = "/mcp"
	MetadataBase = "/.well-known/oauth-protected-resource"
	MetadataPath = MetadataBase + MCPPath
	maxBody      = 1 << 20
	// maxManageBody is the most a box:manage caller may send: a draft app's manifest and setup files at their limits.
	maxManageBody = 8 << 20
)

// Site is the box's addresses as YouEye ID knows them.
type Site struct {
	// Resource is https://<domain>/mcp.
	Resource string
	// Issuer is YouEye ID's issuer, the authorization server of /mcp.
	Issuer string
}

// SiteFunc gives the current Site (the domain can change while youeye-api runs).
type SiteFunc func(ctx context.Context) (Site, error)

// Handler serves youeye-api.
type Handler struct {
	MCP     *mcp.Server
	Checker auth.Checker
	Site    SiteFunc
	Log     *slog.Logger
	// Scopes are the scopes listed in the metadata.
	Scopes []string
}

// ServeHTTP routes a request.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	switch r.URL.Path {
	case MCPPath:
		h.serveMCP(w, r)
	case MetadataBase, MetadataPath:
		h.serveMetadata(w, r)
	case "/healthz":
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func (h *Handler) site(ctx context.Context) (Site, bool) {
	site, err := h.Site(ctx)
	if err != nil {
		h.logError("read the box's address", err)
		return Site{}, false
	}
	return site, true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (h *Handler) serveMetadata(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	site, ok := h.site(r.Context())
	if !ok {
		http.Error(w, "YouEye ID is not reachable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", "*")
	writeJSON(w, http.StatusOK, map[string]any{
		"resource":                 site.Resource,
		"resource_name":            "YouEye",
		"authorization_servers":    []string{site.Issuer},
		"scopes_supported":         h.Scopes,
		"bearer_methods_supported": []string{"header"},
	})
}

// sameOrigin says whether an Origin header names the resource's own origin. Agents send none; a browser page on
// another site must not reach /mcp with a person's credential (DNS rebinding, MCP's transport rules).
func sameOrigin(origin, resource string) bool {
	o, err := url.Parse(origin)
	if err != nil {
		return false
	}
	res, err := url.Parse(resource)
	if err != nil {
		return false
	}
	return strings.EqualFold(o.Scheme, res.Scheme) && strings.EqualFold(o.Host, res.Host)
}

func bearer(r *http.Request) string {
	header := r.Header.Get("Authorization")
	scheme, token, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}

func (h *Handler) challenge(w http.ResponseWriter, site Site, invalid bool) {
	metadata := strings.TrimSuffix(site.Resource, MCPPath) + MetadataPath
	value := `Bearer resource_metadata="` + metadata + `"`
	if invalid {
		value += `, error="invalid_token", error_description="The credential is not valid for this box. Sign in again."`
	}
	w.Header().Set("WWW-Authenticate", value)
	writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Sign in with YouEye ID first."})
}

func acceptsJSON(r *http.Request) bool {
	accept := r.Header.Get("Accept")
	if accept == "" {
		return true
	}
	for _, part := range strings.Split(accept, ",") {
		media := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
		if media == "application/json" || media == "application/*" || media == "*/*" {
			return true
		}
	}
	return false
}

func (h *Handler) serveMCP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		// No server-to-client stream: youeye-api answers each request in its response (GET is 405 by MCP's rules).
		w.Header().Set("Allow", "POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	site, ok := h.site(r.Context())
	if !ok {
		http.Error(w, "YouEye ID is not reachable", http.StatusServiceUnavailable)
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" && !sameOrigin(origin, site.Resource) {
		http.Error(w, "requests from other sites are refused", http.StatusForbidden)
		return
	}
	if version := r.Header.Get("MCP-Protocol-Version"); version != "" && !slices.Contains(mcp.Versions, version) {
		http.Error(w, "unsupported MCP protocol version "+version, http.StatusBadRequest)
		return
	}
	credential := bearer(r)
	if credential == "" {
		h.challenge(w, site, false)
		return
	}
	caller, err := h.Checker.Check(r.Context(), credential, site.Resource)
	if errors.Is(err, auth.ErrInvalid) {
		h.challenge(w, site, true)
		return
	}
	if err != nil {
		h.logError("check a credential", err)
		http.Error(w, "YouEye ID is not reachable; try again in a moment", http.StatusServiceUnavailable)
		return
	}
	if media := strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]); media != "application/json" {
		http.Error(w, "send application/json", http.StatusUnsupportedMediaType)
		return
	}
	if !acceptsJSON(r) {
		http.Error(w, "youeye-api answers with application/json", http.StatusNotAcceptable)
		return
	}
	caller.Address = forwardedClient(r)
	limit := int64(maxBody)
	if caller.Has(auth.ScopeBoxManage) {
		limit = maxManageBody
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		http.Error(w, fmt.Sprintf("the message is larger than %d bytes", limit), http.StatusRequestEntityTooLarge)
		return
	}
	call := &mcp.Call{Caller: caller, Audit: h.audit(caller)}
	response := h.MCP.Handle(r.Context(), call, body)
	if response == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

// forwardedClient is the agent's address as Caddy saw it: the last X-Forwarded-For entry, the one Caddy itself wrote
// (youeye-api's network rule lets only Caddy and the host reach its port). Empty when there is none.
func forwardedClient(r *http.Request) string {
	values := r.Header.Values("X-Forwarded-For")
	if len(values) == 0 {
		return ""
	}
	parts := strings.Split(values[len(values)-1], ",")
	// As an address and nothing else (no zone, IPv4 not in IPv6 form), as the Control Panel's door reads it.
	ip, err := netip.ParseAddr(strings.TrimSpace(parts[len(parts)-1]))
	if err != nil {
		return ""
	}
	return ip.Unmap().WithZone("").String()
}

// audit writes an activity line before the answer goes out, bounded to 5 seconds, and even when the agent hung up.
func (h *Handler) audit(caller *auth.Caller) func(context.Context, mcp.Activity) {
	return func(ctx context.Context, activity mcp.Activity) {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := h.Checker.Record(ctx, caller, activity); err != nil {
			h.logError("record an activity line", err)
		}
	}
}

func (h *Handler) logError(what string, err error) {
	if h.Log != nil {
		h.Log.Error(what, "error", err)
	}
}
