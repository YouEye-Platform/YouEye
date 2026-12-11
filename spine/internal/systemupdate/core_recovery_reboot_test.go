package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
)

func TestRecoveredPowerNewBootNeverRepeatsUncertainStart(t *testing.T) {
	for _, mode := range []string{"lost-after", "lost-before", "same-boot", "observe", "foreign-owner"} {
		t.Run(mode, func(t *testing.T) {
			m, _, target := coreJournalFixture(t)
			j := prepareCoreFixture(t, m, target)
			j.Phase = "recovering"
			p := NativeCoreCheckpoint{Root: m.Root, DataRoot: t.TempDir(), MachineObservation: func() (CoreMachineIdentity, error) { return j.Previous.Machine, nil }, recoveryPreviousBoot: "11111111-1111-1111-1111-111111111111", recoveryCurrentBoot: "22222222-2222-2222-2222-222222222222"}
			if mode == "same-boot" {
				p.recoveryCurrentBoot = p.recoveryPreviousBoot
			}
			if err := (CoreLifecycleBarrier{Root: filepath.Join(p.DataRoot, "state", "app-updates")}).Begin(j); err != nil {
				t.Fatal(err)
			}
			c := CoreCheckpointContainer{Name: "youeye-caddy", UUID: "fixture", Running: true}
			a := coreCompletionContainer{Status: "Stopped", Config: map[string]string{"volatile.uuid": c.UUID, "user.youeye.core-request": j.RequestID, "boot.autostart": "false"}}
			if mode == "foreign-owner" {
				a.Config["user.youeye.core-request"] = "foreign"
			}
			starts := 0
			p.Capture = func(_ context.Context, _ string, args ...string) ([]byte, error) {
				if args[0] == "query" {
					if args[1] == "/1.0/operations?recursion=1" {
						return []byte(coreProviderResponse(`{}`)), nil
					}
					return json.Marshal(a)
				}
				if args[0] == "start" {
					starts++
					if mode != "lost-before" {
						a.Status = "Running"
					}
					return nil, fmt.Errorf("lost acknowledgement")
				}
				t.Fatal(args)
				return nil, nil
			}
			_, err := p.resumeRecoveredPower(context.Background(), j, c, a, mode == "observe")
			if (err == nil) != (mode == "lost-after") {
				t.Fatal(mode, err)
			}
			if mode == "lost-after" || mode == "lost-before" {
				for _, observe := range []bool{true, false} {
					_, err = p.resumeRecoveredPower(context.Background(), j, c, a, observe)
					if (err == nil) != (mode == "lost-after") {
						t.Fatal(err)
					}
				}
				if starts != 1 {
					t.Fatal("repeated start", starts)
				}
			} else if starts != 0 {
				t.Fatal("inadmissible start")
			}
		})
	}
}
