package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ErrInvalid is a credential YouEye ID does not accept: unknown, expired, revoked, or for another resource.
var ErrInvalid = errors.New("the credential is not valid")

// Checker checks a credential presented for resource (this box's https://<domain>/mcp).
type Checker interface {
	Check(ctx context.Context, credential, resource string) (*Caller, error)
	// Record writes one activity line for the grant behind caller.
	Record(ctx context.Context, caller *Caller, activity any) error
}

// Identity is YouEye ID's internal API as youeye-api reaches it: POST /internal/v1/<operation> with {"args": [...]},
// answered {"result": …} (200), {"error": …} (422, a refusal), 404 (an operation this YouEye ID does not have) or 503.
// YouEye ID lets youeye-api call only the agents.* operations it needs, with youeye-api's own key and from its address.
type Identity struct {
	// Base is YouEye ID's internal address, e.g. http://10.0.0.18:3001.
	Base string
	// Token returns youeye-api's key for YouEye ID (read at each call, so a renewed key needs no restart).
	Token func() (string, error)
	HTTP  *http.Client
}

func (i Identity) client() *http.Client {
	if i.HTTP != nil {
		return i.HTTP
	}
	return &http.Client{Timeout: 10 * time.Second}
}

// ErrRefused is an operation YouEye ID refused (422).
type ErrRefused struct {
	Name, Message, Code string
}

func (e *ErrRefused) Error() string { return "YouEye ID refused: " + e.Message }

// Call runs one internal operation.
func (i Identity) Call(ctx context.Context, operation string, out any, args ...any) error {
	token, err := i.Token()
	if err != nil {
		return fmt.Errorf("youeye-api's key for YouEye ID: %w", err)
	}
	if args == nil {
		args = []any{}
	}
	raw, err := json.Marshal(map[string]any{"args": args})
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(i.Base, "/")+"/internal/v1/"+operation, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := i.client().Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	if err != nil {
		return err
	}
	switch response.StatusCode {
	case http.StatusOK:
		if out == nil {
			return nil
		}
		var envelope struct {
			Result json.RawMessage `json:"result"`
		}
		if err := json.Unmarshal(data, &envelope); err != nil {
			return fmt.Errorf("YouEye ID answered %s with unreadable JSON: %w", operation, err)
		}
		if len(envelope.Result) == 0 {
			envelope.Result = json.RawMessage("null")
		}
		return json.Unmarshal(envelope.Result, out)
	case http.StatusUnprocessableEntity:
		var envelope struct {
			Error struct {
				Name    string `json:"name"`
				Message string `json:"message"`
				Code    string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(data, &envelope)
		return &ErrRefused{Name: envelope.Error.Name, Message: envelope.Error.Message, Code: envelope.Error.Code}
	default:
		return fmt.Errorf("YouEye ID answered %s with %d", operation, response.StatusCode)
	}
}

// Check asks YouEye ID who stands behind credential. YouEye ID compares resource with the box's own /mcp address.
func (i Identity) Check(ctx context.Context, credential, resource string) (*Caller, error) {
	if credential == "" || len(credential) > 4096 {
		return nil, ErrInvalid
	}
	var caller *Caller
	if err := i.Call(ctx, "agents.check", &caller, map[string]string{"credential": credential, "resource": resource}); err != nil {
		return nil, err
	}
	if caller == nil {
		return nil, ErrInvalid
	}
	if caller.Subject == "" || caller.GrantID == "" || (caller.Kind != KindAgent && caller.Kind != KindKey) {
		return nil, fmt.Errorf("YouEye ID's credential check answered without a person or a grant")
	}
	if caller.ExpiresAt != nil && !caller.ExpiresAt.After(time.Now()) {
		return nil, ErrInvalid
	}
	caller.Credential = credential
	return caller, nil
}

// Record writes one activity line.
func (i Identity) Record(ctx context.Context, caller *Caller, activity any) error {
	return i.Call(ctx, "agents.record", nil, map[string]any{"grantId": caller.GrantID, "activity": activity})
}

// Timeline access (TimelineAccess.Access).
const (
	TimelineEntries = "entries" // the person let this agent read their timeline entries: Key opens them for this call
	TimelineCounts  = "counts"  // only how many there are (Reason says why)
)

// Why an agent gets only the counts of the person's timeline (TimelineAccess.Reason).
const (
	TimelineNotGiven  = "not-given" // the person did not let it read entries, or what they allowed ended
	TimelineReconnect = "reconnect" // allowed for another sign-in of this agent, or this sign-in is from before
	TimelineNoScope   = "scope"     // the grant does not hold timeline:read
)

// TimelineKey is what opens the person's timeline entries for one call: the timeline key wrapped to the agent's seal
// key, and the seal key's private half from the agent's own credential. Sent to the dashboard in a request body only,
// never logged or kept.
type TimelineKey struct {
	KeyID      string `json:"keyId"`
	PrivateKey string `json:"privateKey"`
	Wrapped    string `json:"wrapped"`
}

// TimelineAccess is what an agent may read of the person's timeline for this call (YouEye ID's agents.timeline).
type TimelineAccess struct {
	Access string `json:"access"`
	Reason string `json:"reason,omitempty"`
	// Identity is the person the entries are of (the caller's Subject).
	Identity string `json:"identity,omitempty"`
	TimelineKey
	// Mode is how the person allowed it: once (this call used it up), expires (until ExpiresAt) or always.
	Mode      string     `json:"mode,omitempty"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
}

// Timeline asks YouEye ID what the agent behind credential may read of the person's timeline now. A one-time
// permission is used up by this call. ErrInvalid when the credential is not valid here.
func (i Identity) Timeline(ctx context.Context, credential, resource string) (*TimelineAccess, error) {
	if credential == "" || len(credential) > 4096 {
		return nil, ErrInvalid
	}
	var access *TimelineAccess
	if err := i.Call(ctx, "agents.timeline", &access, map[string]string{"credential": credential, "resource": resource}); err != nil {
		return nil, err
	}
	if access == nil {
		return nil, ErrInvalid
	}
	if access.Access == TimelineEntries && (access.Identity == "" || access.KeyID == "" || access.PrivateKey == "" || access.Wrapped == "") {
		return nil, fmt.Errorf("YouEye ID's timeline answer has no key")
	}
	if access.Access != TimelineEntries && access.Access != TimelineCounts {
		return nil, fmt.Errorf("YouEye ID's timeline answer is neither entries nor counts")
	}
	return access, nil
}

// ForgetTimeline tells YouEye ID that wrapped no longer opens the person's entries (they set a new PIN since).
func (i Identity) ForgetTimeline(ctx context.Context, credential, resource, wrapped string) error {
	return i.Call(ctx, "agents.timelineForget", nil, map[string]string{"credential": credential, "resource": resource, "wrapped": wrapped})
}

// Site is the box's addresses as YouEye ID knows them.
type Site struct {
	// Resource is https://<domain>/mcp.
	Resource string `json:"resource"`
	// Issuer is YouEye ID's issuer for agents (https://<identity host>).
	Issuer string `json:"issuer"`
	// Host is the box's domain.
	Host string `json:"host"`
	// Name is the box's own name, one line; empty when YouEye ID does not say.
	Name string `json:"name"`
}

// Site asks YouEye ID for the box's addresses.
func (i Identity) Site(ctx context.Context) (Site, error) {
	var site Site
	if err := i.Call(ctx, "agents.site", &site); err != nil {
		return Site{}, err
	}
	if site.Resource == "" || site.Issuer == "" || site.Host == "" {
		return Site{}, errors.New("YouEye ID does not know the box's address yet")
	}
	return site, nil
}

// SiteCache keeps the Site for a while: the domain changes rarely, and a change restarts nothing here. One read runs
// at a time; meanwhile the others answer from the last Site (or wait for that read when there is none yet). After a
// failed read it asks again no sooner than its retry time, so requests while YouEye ID is down do not queue on it.
type SiteCache struct {
	identity interface {
		Site(ctx context.Context) (Site, error)
	}
	ttl   time.Duration
	retry time.Duration

	mu       sync.Mutex
	site     Site
	fetched  time.Time
	failed   time.Time
	err      error
	inflight chan struct{}
}

// NewSiteCache makes a cache over identity's Site.
func NewSiteCache(identity interface {
	Site(ctx context.Context) (Site, error)
}, ttl time.Duration) *SiteCache {
	return &SiteCache{identity: identity, ttl: ttl, retry: 5 * time.Second}
}

// Get is the Site, read again once older than the cache's time.
func (c *SiteCache) Get(ctx context.Context) (Site, error) {
	c.mu.Lock()
	for {
		known := !c.fetched.IsZero()
		switch {
		case known && time.Since(c.fetched) < c.ttl:
			site := c.site
			c.mu.Unlock()
			return site, nil
		case !c.failed.IsZero() && time.Since(c.failed) < c.retry:
			site, err := c.site, c.err
			c.mu.Unlock()
			if known {
				// YouEye ID answers again soon; the last address is still the best one meanwhile.
				return site, nil
			}
			return Site{}, err
		case c.inflight != nil && known:
			site := c.site
			c.mu.Unlock()
			return site, nil
		case c.inflight != nil:
			wait := c.inflight
			c.mu.Unlock()
			select {
			case <-wait:
			case <-ctx.Done():
				return Site{}, ctx.Err()
			}
			// The read waited for is the answer, whatever the cache's time.
			c.mu.Lock()
			if !c.fetched.IsZero() {
				site := c.site
				c.mu.Unlock()
				return site, nil
			}
			if c.err != nil {
				err := c.err
				c.mu.Unlock()
				return Site{}, err
			}
			continue
		}
		break
	}
	done := make(chan struct{})
	// Waiters take this read's answer: an error from an earlier one is no answer of it.
	c.inflight, c.err = done, nil
	c.mu.Unlock()
	site, err := c.identity.Site(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.inflight = nil
	close(done)
	if err != nil {
		// A request given up on says nothing about YouEye ID.
		if ctx.Err() == nil {
			c.failed, c.err = time.Now(), err
		}
		if !c.fetched.IsZero() {
			return c.site, nil
		}
		return Site{}, err
	}
	c.site, c.fetched, c.failed, c.err = site, time.Now(), time.Time{}, nil
	return site, nil
}
