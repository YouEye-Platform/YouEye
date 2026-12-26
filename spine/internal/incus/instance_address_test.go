package incus

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestInstanceIPv4ReadsOnlyThatInstance(t *testing.T) {
	old := QueryInstanceState
	t.Cleanup(func() { QueryInstanceState = old })
	answers := map[string]string{
		"app-a": `{"network":{
			"docker0":{"addresses":[{"family":"inet","address":"172.17.0.1","scope":"global"}]},
			"eth0":{"addresses":[{"family":"inet6","address":"fd00::5","scope":"global"},
				{"family":"inet","address":"169.254.3.4","scope":"link"},{"family":"inet","address":"10.0.0.5","scope":"global"}]},
			"lo":{"addresses":[{"family":"inet","address":"127.0.0.1","scope":"local"}]}}}`,
		"app-b":   `{"network":{"net1":{"addresses":[{"family":"inet","address":"10.0.1.6","scope":"global"}]}}}`,
		"stopped": `{"network":null}`,
		"broken":  `not json`,
	}
	var asked []string
	QueryInstanceState = func(_ context.Context, name string) ([]byte, error) {
		asked = append(asked, name)
		if answer, ok := answers[name]; ok {
			return []byte(answer), nil
		}
		return nil, errors.New("not found")
	}
	for name, want := range map[string]string{"app-a": "10.0.0.5", "app-b": "10.0.1.6"} {
		if got, err := InstanceIPv4(name); err != nil || got != want {
			t.Errorf("%s: %q, %v, want %q", name, got, err, want)
		}
	}
	for _, name := range []string{"stopped", "broken", "missing"} {
		if got, err := InstanceIPv4(name); err == nil || got != "" || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %q, %v, want an error naming it", name, got, err)
		}
	}
	if len(asked) != 5 {
		t.Errorf("asked for %q, want each instance once", asked)
	}
}
