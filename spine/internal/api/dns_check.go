package api

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/dnscheck"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// dnsCheckService says whether the box's own name resolves through the home network's DNS servers (rebinding
// protection on the router drops answers that point at private addresses).
type dnsCheckService interface {
	Check(ctx context.Context, fresh bool) dnscheck.Report
}

// dnsCheckReuse is how long one result answers every caller: the setup page and Settings may ask often, the
// router's answer does not change that fast.
const dnsCheckReuse = 15 * time.Second

// dnsCheckFreshReuse is the reuse for "check again" (?fresh=1): checks still run one at a time.
const dnsCheckFreshReuse = 2 * time.Second

// BoxDNSCheck checks the domain in youeye.yaml and its Control Panel subdomain against the box's LAN address.
type BoxDNSCheck struct {
	Checker *dnscheck.Checker
	Config  func() (*YouEyeConfig, error)
	Address func() string
	Now     func() time.Time

	mu     sync.Mutex
	last   *dnscheck.Report
	lastAt time.Time
}

func NewBoxDNSCheck() *BoxDNSCheck {
	return &BoxDNSCheck{Checker: dnscheck.NewDefault(), Config: loadYouEyeConfig, Address: boxAddress}
}

// boxAddress is the box's primary IPv4 address, else the one last stored after a deploy or an IP change.
func boxAddress() string {
	if ip := util.DetectPrimaryIP(); net.ParseIP(ip) != nil {
		return ip
	}
	if ip, err := util.ReadStoredHostIP(); err == nil && net.ParseIP(ip) != nil {
		return ip
	}
	return ""
}

// Run checks now, without reusing a result.
func (check *BoxDNSCheck) Run(ctx context.Context) dnscheck.Report {
	domain, control := "", "control"
	if check.Config != nil {
		if config, err := check.Config(); err == nil && config != nil {
			domain = config.Domain
			if value, ok := config.Subdomains["control"]; ok {
				control = value
			}
		}
	}
	domain = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domain)), ".")
	// An IP address or a .local name is not a DNS record the router answers for.
	if net.ParseIP(domain) != nil || domain == "local" || strings.HasSuffix(domain, ".local") {
		domain = ""
	}
	expected := ""
	if check.Address != nil {
		expected = check.Address()
	}
	return check.Checker.Run(ctx, domain, dnscheck.Names(domain, control), expected)
}

// Check returns a recent result or checks now; fresh (the owner's "check again") reuses one only seconds old. A
// check cut short by its caller is not kept for the next one.
func (check *BoxDNSCheck) Check(ctx context.Context, fresh bool) dnscheck.Report {
	now := time.Now
	if check.Now != nil {
		now = check.Now
	}
	reuse := dnsCheckReuse
	if fresh {
		reuse = dnsCheckFreshReuse
	}
	check.mu.Lock()
	defer check.mu.Unlock()
	if check.last != nil && now().Sub(check.lastAt) < reuse {
		return *check.last
	}
	report := check.Run(ctx)
	if ctx.Err() == nil {
		check.last, check.lastAt = &report, now()
	}
	return report
}

func (server *Server) handleDNSCheck(response http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet {
		errorResponse(response, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ctx, cancel := context.WithTimeout(request.Context(), 20*time.Second)
	defer cancel()
	jsonResponse(response, server.dnsCheck.Check(ctx, request.URL.Query().Get("fresh") == "1"))
}
