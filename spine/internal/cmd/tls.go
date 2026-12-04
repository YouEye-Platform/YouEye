package cmd

import (
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var tlsCmd = &cobra.Command{
	Use:   "tls",
	Short: "Manage TLS certificates",
}

// tlsNow is the clock for "days left"; tests set it.
var tlsNow = time.Now

var tlsStatusCmd = &cobra.Command{
	Use:   "status",
	Short: "Show current TLS mode and certificate info",
	Long: "Shows the TLS mode and the certificate in use. With a YouEye Names name it\n" +
		"also shows where the name stands: the certificate's expiry and days left, the\n" +
		"last contact with the YouEye Names service, the next check, the last error\n" +
		"with its reference, and whether the box's own certificate is in use\n" +
		"('youeye tls fallback').",
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireCP(); err != nil {
			return err
		}
		data, err := controlClient.Get("/api/tls/status")
		if err != nil {
			return err
		}

		output.Section("TLS Status")
		output.StatusLine("Mode", firstOf(data, "mode"), "")

		hasExternal := firstOf(data, "hasExternalCert")
		output.StatusLine("External Cert", hasExternal, "")

		if subjects, ok := data["subjects"].([]interface{}); ok && len(subjects) > 0 {
			for _, s := range subjects {
				output.StatusLine("Subject", fmt.Sprintf("%v", s), "")
			}
		}

		if warning := firstOf(data, "expiryWarning"); warning == "true" {
			output.Warn("Certificate is nearing expiry!")
		}

		if cert, ok := data["cert"].(map[string]interface{}); ok && cert != nil {
			output.StatusLine("Issuer", firstOf(cert, "issuer"), "")
			output.StatusLine("Expires", expiryText(firstOf(cert, "expiresAt", "notAfter", "expires")), "")
		}

		// The Names status is optional: an older Control Panel or a box without a name has none.
		names, err := controlClient.Get("/api/tls/youeye-names/status")
		if err == nil {
			printNamesTLSStatus(names)
		}
		return nil
	},
}

// expiryText is the date with the days left ("2027-01-31 12:00 UTC (40 days left)").
func expiryText(value string) string {
	if value == "" {
		return ""
	}
	at, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return value
	}
	text := at.UTC().Format("2006-01-02 15:04 UTC")
	left := at.Sub(tlsNow())
	days := int(math.Floor(left.Hours() / 24))
	switch {
	case left <= 0:
		ago := int(math.Floor(-left.Hours() / 24))
		if ago == 0 {
			return text + " (expired today)"
		}
		return fmt.Sprintf("%s (expired %d day%s ago)", text, ago, tlsPlural(ago))
	case days == 0:
		return fmt.Sprintf("%s (%d hour%s left)", text, int(left.Hours()), tlsPlural(int(left.Hours())))
	default:
		return fmt.Sprintf("%s (%d day%s left)", text, days, tlsPlural(days))
	}
}

func tlsPlural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func tlsTimeText(value string) string {
	if value == "" {
		return "never"
	}
	at, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return value
	}
	return at.UTC().Format("2006-01-02 15:04 UTC")
}

func printNamesTLSStatus(data map[string]interface{}) {
	if active, _ := data["active"].(bool); !active {
		return
	}
	state, ok := data["state"].(map[string]interface{})
	if !ok {
		return
	}
	output.Section("YouEye Names")
	output.StatusLine("Name", firstOf(state, "fqdn"), "")
	output.StatusLine("Status", firstOf(state, "status"), "")
	if cert, ok := state["certificate"].(map[string]interface{}); ok {
		output.StatusLine("Cert expires", expiryText(firstOf(cert, "expiresAt")), "")
	}
	output.StatusLine("Broker contact", tlsTimeText(firstOf(state, "lastBrokerContactAt")), "")
	output.StatusLine("Next check", tlsTimeText(firstOf(state, "nextCheckAt")), "")
	if lastError, ok := state["lastError"].(map[string]interface{}); ok {
		text := firstOf(lastError, "code")
		if ref := firstOf(lastError, "requestId"); ref != "" {
			text += " (reference " + ref + ")"
		}
		if at := firstOf(lastError, "at"); at != "" {
			text += " at " + tlsTimeText(at)
		}
		output.StatusLine("Last error", text, output.Yellow)
	} else {
		output.StatusLine("Last error", "none", "")
	}
	fallback, _ := data["fallback"].(map[string]interface{})
	if on, _ := fallback["on"].(bool); on {
		text := "in use since " + tlsTimeText(firstOf(fallback, "since"))
		switch firstOf(fallback, "reason") {
		case "expiring":
			text += " (the Names certificate could not be renewed in time; back after the next renewal)"
		case "owner":
			text += " (turned on with 'youeye tls fallback on')"
		}
		output.StatusLine("Box certificate", text, output.Yellow)
	} else {
		output.StatusLine("Box certificate", "not in use", "")
	}
}

var tlsFallbackCmd = &cobra.Command{
	Use:   "fallback on|off",
	Short: "Serve the YouEye Names name with the box's own certificate, or stop",
	Long: "Serves the YouEye Names name and its subdomains with a certificate from the\n" +
		"box's own CA (on), or with the YouEye Names certificate again (off). Use it\n" +
		"when the YouEye Names service can't renew the certificate. The stored Names\n" +
		"certificate is kept, so 'off' brings it back at once. Devices that don't trust\n" +
		"the box CA show a warning while it is on.\n\n" +
		"YouEye also turns it on by itself in the last day before the Names certificate\n" +
		"expires when renewal fails, and off after the next renewal. One you turn on\n" +
		"stays on until you turn it off.",
	Args:      cobra.ExactArgs(1),
	ValidArgs: []string{"on", "off"},
	RunE: func(cmd *cobra.Command, args []string) error {
		choice := strings.ToLower(strings.TrimSpace(args[0]))
		if choice != "on" && choice != "off" {
			return fmt.Errorf("say on or off (got %q)", args[0])
		}
		if err := requireCP(); err != nil {
			return err
		}
		if _, err := controlClient.Post("/api/tls/youeye-names/fallback", map[string]interface{}{"on": choice == "on"}); err != nil {
			return cpPlainError(err)
		}
		if choice == "on" {
			output.Success("The box's own certificate now serves the YouEye Names name. Devices that don't trust the box CA warn; 'youeye tls fallback off' brings the Names certificate back.")
		} else {
			output.Success("The YouEye Names certificate is in use again.")
		}
		return nil
	},
}

func init() {
	tlsCmd.AddCommand(tlsStatusCmd)
	tlsCmd.AddCommand(tlsFallbackCmd)
}
