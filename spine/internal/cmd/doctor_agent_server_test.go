package cmd

import (
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/apihost"
)

func TestCheckAgentServerWarnsAndNeverFails(t *testing.T) {
	oldRun, oldStatus := doctorRunCommand, doctorAgentStatus
	t.Cleanup(func() { doctorRunCommand, doctorAgentStatus = oldRun, oldStatus })
	listed := ""
	doctorRunCommand = func(name string, args ...string) (string, error) {
		if name != "incus" || strings.Join(args, " ") != "list ^youeye-api$ --format csv -c s" {
			t.Fatalf("unexpected %s %v", name, args)
		}
		return listed, nil
	}
	for _, tc := range []struct {
		status apihost.Status
		listed string
		want   doctorStatus
		says   string
	}{
		{apihost.Status{State: apihost.StateRunning}, "RUNNING\n", doctorOK, "RUNNING"},
		{apihost.Status{State: apihost.StateRunning}, "STOPPED\n", doctorWarn, "not RUNNING"},
		{apihost.Status{State: apihost.StateStarting}, "", doctorWarn, "not RUNNING"},
		{apihost.Status{State: apihost.StateRetrying, Error: "youeye-api did not answer"}, "", doctorWarn, "keeps trying"},
		{apihost.Status{State: apihost.StateAbsent}, "", doctorOK, "not made yet"},
	} {
		status := tc.status
		doctorAgentStatus = func() apihost.Status { return status }
		listed = tc.listed
		check := checkAgentServer()
		if check.Status != tc.want || !strings.Contains(check.Summary, tc.says) {
			t.Fatalf("%+v listed %q: %+v", tc.status, tc.listed, check)
		}
		if tc.status.Error != "" && !strings.Contains(check.Detail, tc.status.Error) {
			t.Fatalf("detail lacks the error: %+v", check)
		}
	}
}
