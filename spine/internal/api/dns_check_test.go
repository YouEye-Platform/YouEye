package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/dnscheck"
)

func fakeDNSCheck(domain string, subdomains map[string]string, asked *[]string) *BoxDNSCheck {
	clock := time.Date(2026, 11, 30, 1, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	return &BoxDNSCheck{
		Checker: &dnscheck.Checker{
			Resolvers: func() ([]string, error) { return []string{"192.168.1.1"}, nil },
			Lookup: func(_ context.Context, _ string, name string) dnscheck.Answer {
				mu.Lock()
				*asked = append(*asked, name)
				mu.Unlock()
				return dnscheck.Answer{Rcode: "nxdomain"}
			},
			Public: func(context.Context, string) dnscheck.PublicAnswer {
				return dnscheck.PublicAnswer{Source: "public", Answer: dnscheck.Answer{Rcode: "noerror", Addresses: []string{"192.168.1.10"}}}
			},
			Now: func() time.Time { return clock },
		},
		Config:  func() (*YouEyeConfig, error) { return &YouEyeConfig{Domain: domain, Subdomains: subdomains}, nil },
		Address: func() string { return "192.168.1.10" },
		Now:     func() time.Time { return clock },
	}
}

func TestBoxDNSCheckAsksTheDomainAndControlSubdomain(t *testing.T) {
	var asked []string
	check := fakeDNSCheck("Box.Example.Test", map[string]string{"control": "admin"}, &asked)
	report := check.Check(context.Background(), false)
	if report.Result != dnscheck.PrivateAnswerDropped || report.Domain != "box.example.test" || report.ExpectedAddress != "192.168.1.10" {
		t.Fatalf("report = %+v", report)
	}
	// Each name is asked twice: a dropped answer is asked once more before it is reported.
	names := map[string]int{}
	for _, name := range asked {
		names[name]++
	}
	if !reflect.DeepEqual(names, map[string]int{"box.example.test": 2, "admin.box.example.test": 2}) {
		t.Fatalf("asked = %v", asked)
	}
	// A second caller within the reuse window gets the same report without new lookups.
	again := check.Check(context.Background(), false)
	if len(asked) != 4 || again.CheckedAt != report.CheckedAt {
		t.Fatalf("reused check asked again: %v", asked)
	}
	clock := time.Date(2026, 11, 30, 1, 1, 0, 0, time.UTC)
	check.Now = func() time.Time { return clock }
	check.Check(context.Background(), false)
	if len(asked) != 8 {
		t.Fatalf("an old report was reused: %v", asked)
	}
}

func TestBoxDNSCheckAgainAndCutShort(t *testing.T) {
	var asked []string
	check := fakeDNSCheck("box.example.test", nil, &asked)
	clock := time.Date(2026, 11, 30, 1, 0, 0, 0, time.UTC)
	check.Now = func() time.Time { return clock }
	check.Check(context.Background(), false)
	// "Check again" five seconds later asks the network again; the plain reuse window would not.
	clock = clock.Add(5 * time.Second)
	check.Check(context.Background(), false)
	if len(asked) != 4 {
		t.Fatalf("reuse window: %v", asked)
	}
	check.Check(context.Background(), true)
	if len(asked) != 8 {
		t.Fatalf("fresh check reused an older report: %v", asked)
	}
	// A check whose caller went away is not kept for the next caller.
	clock = clock.Add(time.Minute)
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	check.Check(cancelled, false)
	before := len(asked)
	check.Check(context.Background(), false)
	if len(asked) == before {
		t.Fatal("a cut-short check was reused")
	}
}

func TestBoxDNSCheckSkipsNamesTheRouterCannotAnswer(t *testing.T) {
	for _, domain := range []string{"", "192.168.1.10", "youeye.local"} {
		var asked []string
		report := fakeDNSCheck(domain, nil, &asked).Run(context.Background())
		if report.Result != dnscheck.Unavailable || report.Reason != dnscheck.ReasonNoDomain || len(asked) != 0 {
			t.Fatalf("%q: report = %+v, asked %v", domain, report, asked)
		}
	}
}

func TestDNSCheckRoute(t *testing.T) {
	var asked []string
	server := &Server{dnsCheck: fakeDNSCheck("box.example.test", nil, &asked)}
	response := httptest.NewRecorder()
	server.handleDNSCheck(response, httptest.NewRequest(http.MethodGet, "/api/appliance/dns-check", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d", response.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["schema"] != dnscheck.Schema || body["result"] != "private-answer-dropped" {
		t.Fatalf("body = %v", body)
	}
	names := body["names"].([]any)
	if len(names) != 2 || names[1].(map[string]any)["name"] != "control.box.example.test" {
		t.Fatalf("names = %v", names)
	}
	response = httptest.NewRecorder()
	server.handleDNSCheck(response, httptest.NewRequest(http.MethodPost, "/api/appliance/dns-check", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST status = %d", response.Code)
	}
}
