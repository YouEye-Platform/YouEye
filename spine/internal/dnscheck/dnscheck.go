// Package dnscheck finds out whether the box's own name resolves on its home network.
//
// Some routers drop DNS answers that point at private addresses (DNS rebinding protection: dnsmasq's
// stop-dns-rebind, unbound's private-address, many ISP routers). A box name whose record holds the box's LAN
// address then resolves on the internet but not at home. The check asks the resolvers the host got from its network
// (DHCP or the static profile: the ones the household's devices use too) for the box's names, asks a public
// resolver over HTTPS for the same names, and compares.
package dnscheck

import (
	"bufio"
	"bytes"
	"context"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const Schema = "youeye.dns-check.v1"

// Result is what one lookup, one name or the whole check found.
type Result string

const (
	// OK: the home network's resolver answers with the box's address.
	OK Result = "ok"
	// PrivateAnswerDropped: the public answer holds a private address and the home network's resolver returns
	// none: DNS rebinding protection.
	PrivateAnswerDropped Result = "private-answer-dropped"
	// NoAnswer: the resolver returns no address and the public answer has none to drop either (the record is
	// missing), or the public answer could not be read.
	NoAnswer Result = "no-answer"
	// WrongAddress: the resolver answers with addresses that are not the box's: other than the public answer, or a
	// private address of another machine in both.
	WrongAddress Result = "wrong-address"
	// Unavailable: nothing could be checked (no domain, no resolver, every resolver silent).
	Unavailable Result = "unavailable"
)

// rank orders results by how much they tell the owner: one resolver that drops the answer is the finding even when
// another one answers.
var rank = map[Result]int{PrivateAnswerDropped: 5, WrongAddress: 4, NoAnswer: 3, OK: 2, Unavailable: 1}

func worst(results []Result) Result {
	best := Unavailable
	for _, result := range results {
		if rank[result] > rank[best] {
			best = result
		}
	}
	return best
}

// Answer is what one DNS server said: its rcode and A records, or the transport error.
type Answer struct {
	Rcode     string   `json:"rcode,omitempty"`
	Addresses []string `json:"addresses"`
	Error     string   `json:"error,omitempty"`
}

func (answer Answer) answered() bool { return answer.Error == "" }

type ResolverAnswer struct {
	Resolver string `json:"resolver"`
	Answer
	Result Result `json:"result"`
}

type PublicAnswer struct {
	Source string `json:"source,omitempty"`
	Answer
}

type NameReport struct {
	Name      string           `json:"name"`
	Result    Result           `json:"result"`
	Public    PublicAnswer     `json:"public"`
	Resolvers []ResolverAnswer `json:"resolvers"`
}

type Report struct {
	Schema          string       `json:"schema"`
	Result          Result       `json:"result"`
	Reason          string       `json:"reason,omitempty"`
	Domain          string       `json:"domain,omitempty"`
	ExpectedAddress string       `json:"expected_address,omitempty"`
	Resolvers       []string     `json:"resolvers"`
	Names           []NameReport `json:"names"`
	CheckedAt       string       `json:"checked_at"`
}

// Reasons for Unavailable.
const (
	ReasonNoDomain         = "no-domain"
	ReasonNoResolver       = "no-resolver"
	ReasonResolverSilent   = "resolver-unreachable"
	ReasonDomainNotChecked = "domain-not-checkable"
)

// The public answer comes over HTTPS first (a router cannot rewrite it), then over plain DNS.
var (
	DefaultDoH    = []string{"https://1.1.1.1/dns-query", "https://9.9.9.9/dns-query"}
	DefaultPublic = []string{"1.1.1.1", "9.9.9.9"}
)

// ResolvedUplinks is systemd-resolved's list of the servers it forwards to (DHCP, static profile or runtime).
const ResolvedUplinks = "/run/systemd/resolve/resolv.conf"

type Checker struct {
	// Resolvers returns the home network's DNS servers (host or host:port).
	Resolvers func() ([]string, error)
	// Lookup asks one of them.
	Lookup func(ctx context.Context, server, name string) Answer
	// Public returns the public answer for name.
	Public  func(ctx context.Context, name string) PublicAnswer
	Now     func() time.Time
	Timeout time.Duration
}

func NewDefault() *Checker {
	client := &http.Client{Timeout: 3 * time.Second}
	return &Checker{
		Resolvers: func() ([]string, error) { return ReadResolvers(ResolvedUplinks) },
		Lookup:    lookupServer,
		Public: func(ctx context.Context, name string) PublicAnswer {
			return PublicLookup(ctx, client, DefaultDoH, DefaultPublic, name)
		},
	}
}

// PublicLookup returns the first answer an HTTPS endpoint gives, else the first a public server gives over plain
// DNS. Both run at once, and each try gets its share of the time left, so endpoints that drop HTTPS without an
// answer still leave time for plain DNS.
func PublicLookup(ctx context.Context, client *http.Client, doh, servers []string, name string) PublicAnswer {
	plain := make(chan PublicAnswer, 1)
	go func() {
		last := PublicAnswer{Answer: Answer{Error: "unreachable", Addresses: []string{}}}
		for index, server := range servers {
			try, cancel := share(ctx, len(servers)-index)
			answer := lookupServer(try, server, name)
			cancel()
			last = PublicAnswer{Source: server, Answer: answer}
			if answer.answered() {
				break
			}
		}
		plain <- last
	}()
	var last *PublicAnswer
	for index, endpoint := range doh {
		try, cancel := share(ctx, len(doh)-index)
		answer := lookupDoH(try, client, endpoint, name)
		cancel()
		if answer.answered() {
			return PublicAnswer{Source: endpoint, Answer: answer}
		}
		last = &PublicAnswer{Source: endpoint, Answer: answer}
	}
	fallback := <-plain
	if !fallback.answered() && last != nil && len(servers) == 0 {
		return *last
	}
	return fallback
}

// share is a context for one of n tries left: its part of the time until ctx's deadline.
func share(ctx context.Context, n int) (context.Context, context.CancelFunc) {
	deadline, ok := ctx.Deadline()
	if !ok || n <= 1 {
		return context.WithCancel(ctx)
	}
	return context.WithTimeout(ctx, time.Until(deadline)/time.Duration(n))
}

// ReadResolvers reads the nameserver lines of a resolv.conf, without resolved's own stub addresses, at most three.
func ReadResolvers(path string) ([]string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var servers []string
	seen := map[string]bool{}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		host, zone, _ := strings.Cut(fields[1], "%")
		ip := net.ParseIP(host)
		if ip == nil || ip.IsUnspecified() || ip.Equal(net.IPv4(127, 0, 0, 53)) || ip.Equal(net.IPv4(127, 0, 0, 54)) {
			continue
		}
		server := ip.String()
		if zone != "" {
			server += "%" + zone
		}
		if seen[server] {
			continue
		}
		seen[server] = true
		servers = append(servers, server)
		if len(servers) == 3 {
			break
		}
	}
	return servers, nil
}

// private reports whether rebind protection drops this address: RFC 1918, loopback, link-local, shared (100.64/10)
// and unspecified addresses.
func private(address string) bool {
	ip := net.ParseIP(address)
	if ip == nil {
		return false
	}
	_, shared, _ := net.ParseCIDR("100.64.0.0/10")
	return ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() || shared.Contains(ip)
}

func contains(addresses []string, address string) bool {
	for _, value := range addresses {
		if value == address {
			return true
		}
	}
	return false
}

func overlap(a, b []string) bool {
	for _, value := range a {
		if contains(b, value) {
			return true
		}
	}
	return false
}

// Classify says what one resolver's answer means, given the public answer and the box's address ("" when unknown).
func Classify(local Answer, public PublicAnswer, expected string) Result {
	// A failed upstream (SERVFAIL) says nothing about the router; rebinding protection answers NXDOMAIN, REFUSED
	// or an empty NOERROR.
	if !local.answered() || local.Rcode == "servfail" {
		return Unavailable
	}
	// A resolver that blocks by answering 0.0.0.0 or a loopback address gave no address for the box.
	addresses := make([]string, 0, len(local.Addresses))
	for _, address := range local.Addresses {
		if ip := net.ParseIP(address); ip != nil && (ip.IsUnspecified() || ip.IsLoopback()) {
			continue
		}
		addresses = append(addresses, address)
	}
	local.Addresses = addresses
	if len(local.Addresses) > 0 {
		if expected != "" && contains(local.Addresses, expected) {
			return OK
		}
		if public.answered() && len(public.Addresses) > 0 && overlap(local.Addresses, public.Addresses) {
			// The network answers what the internet answers. A public address there is the owner's choice (a
			// domain on the router's public address, forwarded to the box): nothing for this check. A private one
			// that is not the box's is a stale record.
			for _, address := range public.Addresses {
				if expected != "" && private(address) {
					return WrongAddress
				}
			}
			return OK
		}
		if expected == "" && !(public.answered() && len(public.Addresses) > 0) {
			return OK
		}
		return WrongAddress
	}
	if public.answered() {
		for _, address := range public.Addresses {
			if private(address) {
				return PrivateAnswerDropped
			}
		}
	}
	return NoAnswer
}

// Names returns the names the check asks for: the domain and its Control Panel subdomain.
func Names(domain, control string) []string {
	domain = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domain)), ".")
	if domain == "" {
		return nil
	}
	names := []string{domain}
	if control = strings.TrimSpace(control); control != "" && validName(control+"."+domain) {
		names = append(names, strings.ToLower(control)+"."+domain)
	}
	return names
}

// Run checks names against the home network's resolvers. expected is the box's LAN address ("" when unknown).
func (checker *Checker) Run(ctx context.Context, domain string, names []string, expected string) Report {
	now := time.Now
	if checker.Now != nil {
		now = checker.Now
	}
	report := Report{
		Schema: Schema, Result: Unavailable, Domain: domain, ExpectedAddress: expected,
		Resolvers: []string{}, Names: []NameReport{},
	}
	unavailable := func(reason string) Report {
		report.Reason = reason
		report.CheckedAt = now().UTC().Format(time.RFC3339)
		return report
	}
	if len(names) == 0 {
		return unavailable(ReasonNoDomain)
	}
	for _, name := range names {
		if !validName(name) {
			return unavailable(ReasonDomainNotChecked)
		}
	}
	resolvers, err := checker.Resolvers()
	if err != nil || len(resolvers) == 0 {
		return unavailable(ReasonNoResolver)
	}
	report.Resolvers = resolvers
	timeout := checker.Timeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}

	report.Names = make([]NameReport, len(names))
	var wait sync.WaitGroup
	for index, name := range names {
		report.Names[index] = NameReport{Name: name, Resolvers: make([]ResolverAnswer, len(resolvers))}
		wait.Add(1)
		go func(index int, name string) {
			defer wait.Done()
			publicCtx, cancel := context.WithTimeout(ctx, 2*timeout)
			defer cancel()
			report.Names[index].Public = checker.Public(publicCtx, name)
		}(index, name)
		for position, server := range resolvers {
			wait.Add(1)
			go func(index, position int, server, name string) {
				defer wait.Done()
				lookupCtx, cancel := context.WithTimeout(ctx, timeout)
				defer cancel()
				answer := checker.Lookup(lookupCtx, server, name)
				if answer.Addresses == nil {
					answer.Addresses = []string{}
				}
				report.Names[index].Resolvers[position] = ResolverAnswer{Resolver: server, Answer: answer}
			}(index, position, server, name)
		}
	}
	wait.Wait()

	// A dropped answer is asked once more before it is reported: one bad moment upstream is not the router's rule.
	for index := range report.Names {
		entry := &report.Names[index]
		if entry.Public.Addresses == nil {
			entry.Public.Addresses = []string{}
		}
		for position := range entry.Resolvers {
			lookup := &entry.Resolvers[position]
			lookup.Result = Classify(lookup.Answer, entry.Public, expected)
			if lookup.Result != PrivateAnswerDropped {
				continue
			}
			wait.Add(1)
			go func(lookup *ResolverAnswer, public PublicAnswer, name string) {
				defer wait.Done()
				lookupCtx, cancel := context.WithTimeout(ctx, timeout)
				defer cancel()
				answer := checker.Lookup(lookupCtx, lookup.Resolver, name)
				if answer.Addresses == nil {
					answer.Addresses = []string{}
				}
				lookup.Answer, lookup.Result = answer, Classify(answer, public, expected)
			}(lookup, entry.Public, entry.Name)
		}
	}
	wait.Wait()

	nameResults := make([]Result, 0, len(names))
	for index := range report.Names {
		entry := &report.Names[index]
		results := make([]Result, 0, len(entry.Resolvers))
		for position := range entry.Resolvers {
			results = append(results, entry.Resolvers[position].Result)
		}
		entry.Result = worst(results)
		nameResults = append(nameResults, entry.Result)
	}
	report.Result = worst(nameResults)
	if report.Result == Unavailable {
		report.Reason = ReasonResolverSilent
	}
	report.CheckedAt = now().UTC().Format(time.RFC3339)
	return report
}
