// Package auth checks the credential an AI agent or a script presents to youeye-api: an access token YouEye ID
// issued for this box's /mcp, or a personal key (yek_…). youeye-api holds no keys and no database of its own: every
// check is a call to YouEye ID's internal API, which answers with the person and the grant behind the credential.
package auth

import (
	"net/netip"
	"slices"
	"strings"
	"time"
)

// Kinds of credential.
const (
	KindAgent = "agent" // an OAuth access token issued to an AI agent the person connected
	KindKey   = "key"   // a personal key the person made in Settings → Keys and access
)

// Scopes youeye-api knows. A grant holds a subset; a tool names the one it needs.
const (
	ScopeAppsRead          = "apps:read"
	ScopeNotificationsRead = "notifications:read"
	ScopeTimelineRead      = "timeline:read"
	ScopeBoxManage         = "box:manage"
)

// Per-app access on a grant (Caller.Apps).
const (
	AppRead   = "read"
	AppChange = "change"
)

// Caller is who stands behind a credential, as YouEye ID answered it for this call.
type Caller struct {
	// Subject is the person's YouEye ID (the sub claim).
	Subject  string `json:"subject"`
	Username string `json:"username"`
	Name     string `json:"name"`
	// Admin is read fresh at every check: a person who stops being an admin loses admin tools at once.
	Admin bool `json:"admin"`
	// Kind is KindAgent or KindKey.
	Kind    string `json:"kind"`
	GrantID string `json:"grantId"`
	// ClientID is the agent's OAuth client (empty for a key).
	ClientID string `json:"clientId"`
	// ClientName is the agent's own name ("Claude Code"), or the key's name.
	ClientName string   `json:"clientName"`
	Scopes     []string `json:"scopes"`
	// Apps is the per-app access: app id → AppRead or AppChange.
	Apps      map[string]string `json:"apps"`
	ExpiresAt *time.Time        `json:"expiresAt,omitempty"`
	// Credential is the credential as presented (never logged), for a door that checks it again itself.
	Credential string `json:"-"`
	// Address is where the agent connected from, as Caddy forwarded it (empty when unknown).
	Address string `json:"-"`
}

// Has says whether the grant holds scope. Managing the box needs more than the scope: an admin (now), an agent signed
// in with YouEye ID (its tokens last an hour; a personal key lives for months) and a call from the home network.
func (c *Caller) Has(scope string) bool {
	if c == nil {
		return false
	}
	if scope == ScopeBoxManage && (!c.Admin || c.Kind != KindAgent || !HomeNetwork(c.Address)) {
		return false
	}
	return slices.Contains(c.Scopes, scope)
}

// AccessPlace is where the person changes what the caller may do, as the agent tells them. A personal key keeps what it
// was made with: other access takes a new key.
func (c *Caller) AccessPlace() string {
	if c != nil && c.Kind == KindKey {
		return "Settings → Keys and access → Personal keys (a key keeps what it was made with: they make a new one)"
	}
	return "Settings → Keys and access → AI agents"
}

var homeNetworks = func() []netip.Prefix {
	var out []netip.Prefix
	for _, cidr := range []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"} {
		out = append(out, netip.MustParsePrefix(cidr))
	}
	return out
}()

// HomeNetwork says whether an address is on a home network: the private IPv4 ranges, IPv4 link-local, and IPv6
// unique-local and link-local. Never loopback (Caddy's view when it could not see the client), shared address space
// (100.64/10, a carrier's or a tunnel's) or a public address. The Control Panel's agent door applies the same rule.
func HomeNetwork(address string) bool {
	ip, err := netip.ParseAddr(strings.TrimSpace(address))
	if err != nil {
		return false
	}
	ip = ip.Unmap().WithZone("")
	for _, prefix := range homeNetworks {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}
