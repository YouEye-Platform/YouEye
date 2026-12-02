package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/dnscheck"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var dnsCheckJSON bool

var networkDNSCheckCmd = &cobra.Command{
	Use:   "dns-check",
	Short: "Check that this server's name resolves through the home network's DNS",
	Long: `Ask the DNS servers this server got from its network (the ones the household's
devices use too) for the server's domain and its control subdomain, ask a public
resolver over HTTPS for the same names, and compare.

Results: ok, private-answer-dropped (the router's DNS rebinding protection drops
answers that point at private addresses), no-answer, wrong-address, unavailable.
Exits non-zero unless the result is ok.`,
	Args: cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		report := api.NewBoxDNSCheck().Run(ctx)
		if dnsCheckJSON {
			encoder := json.NewEncoder(os.Stdout)
			encoder.SetIndent("", "  ")
			if err := encoder.Encode(report); err != nil {
				return err
			}
		} else {
			printDNSCheck(report)
		}
		if report.Result != dnscheck.OK {
			return fmt.Errorf("DNS check: %s", report.Result)
		}
		return nil
	},
}

func init() {
	networkDNSCheckCmd.Flags().BoolVar(&dnsCheckJSON, "json", false, "emit the report as JSON")
	networkCmd.AddCommand(networkDNSCheckCmd)
}

func joinOrNone(values []string) string {
	if len(values) == 0 {
		return "no address"
	}
	return strings.Join(values, ", ")
}

func describeAnswer(answer dnscheck.Answer) string {
	if answer.Error != "" {
		return answer.Error
	}
	if len(answer.Addresses) == 0 {
		return "no address (" + answer.Rcode + ")"
	}
	return joinOrNone(answer.Addresses)
}

func printDNSCheck(report dnscheck.Report) {
	output.Header("YouEye DNS Check")
	if report.Domain != "" {
		output.StatusLine("Domain", report.Domain, "")
	}
	if report.ExpectedAddress != "" {
		output.StatusLine("This server", report.ExpectedAddress, "")
	}
	if len(report.Resolvers) > 0 {
		output.StatusLine("Network DNS", strings.Join(report.Resolvers, ", "), "")
	}
	for _, name := range report.Names {
		output.Section(name.Name)
		source := name.Public.Source
		if source == "" {
			source = "public"
		}
		output.StatusLine("Public answer", describeAnswer(name.Public.Answer)+" ("+source+")", "")
		for _, lookup := range name.Resolvers {
			output.StatusLine(lookup.Resolver, describeAnswer(lookup.Answer)+" → "+string(lookup.Result), resultColor(lookup.Result))
		}
	}
	fmt.Println()
	output.StatusLine("Result", string(report.Result), resultColor(report.Result))
	for _, line := range dnsCheckAdvice(report) {
		fmt.Println("  " + line)
	}
}

func resultColor(result dnscheck.Result) string {
	switch result {
	case dnscheck.OK:
		return output.Green
	case dnscheck.Unavailable:
		return output.Gray
	default:
		return output.Yellow
	}
}

// dnsCheckAdvice says what to do, in the words of docs/youeye-names.md ("Failure modes").
func dnsCheckAdvice(report dnscheck.Report) []string {
	domain, ip := report.Domain, report.ExpectedAddress
	if ip == "" {
		ip = "this server's address"
	}
	switch report.Result {
	case dnscheck.PrivateAnswerDropped:
		return []string{
			"Your router's DNS drops answers that point at private addresses (DNS rebinding",
			"protection), so devices at home cannot find " + domain + ". Either:",
			"  - allow the name on the router:",
			"      FRITZ!Box: Home Network > Network > Network Settings > DNS rebind protection,",
			"        add " + domain + " to the host name exceptions",
			"      OpenWrt: uci add_list dhcp.@dnsmasq[0].rebind_domain='" + domain + "'",
			"        && uci commit dhcp && /etc/init.d/dnsmasq restart",
			"      pfSense: Services > DNS Resolver > Custom options:",
			"        server:  private-domain: \"" + domain + "\"",
			"      OPNsense: Services > Unbound DNS > Advanced > Private Domains: " + domain,
			"  - or make this server the network's DNS server: set the router's DHCP DNS",
			"    server to " + ip + " (this server answers its own names locally).",
		}
	case dnscheck.WrongAddress:
		return []string{
			"The network's DNS answers " + domain + " with another address than " + ip + ".",
			"After an address change run `youeye network refresh`; a router that has its own",
			"entry for the name needs that entry removed or corrected.",
		}
	case dnscheck.NoAnswer:
		return []string{
			"The network's DNS has no address for " + domain + " and the public answer has none",
			"to drop either (or could not be read). For a YouEye Name, Settings > Network >",
			"Check now sends the address again. A name only this server knows needs this server",
			"as the network's DNS server (" + ip + ").",
		}
	case dnscheck.Unavailable:
		switch report.Reason {
		case dnscheck.ReasonNoDomain, dnscheck.ReasonDomainNotChecked:
			return []string{"This server has no DNS name to check yet (finish setup first)."}
		case dnscheck.ReasonNoResolver:
			return []string{"This server has no DNS server from its network (" + dnscheck.ResolvedUplinks + ")."}
		default:
			return []string{"The network's DNS servers did not answer."}
		}
	}
	return nil
}
