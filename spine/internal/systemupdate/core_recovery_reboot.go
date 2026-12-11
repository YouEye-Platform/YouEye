package systemupdate

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

type coreRecoveredBoot struct {
	Schema       string `json:"schema"`
	Request      string `json:"request"`
	Manifest     string `json:"manifest"`
	Name         string `json:"name"`
	UUID         string `json:"uuid"`
	PreviousBoot string `json:"previous_boot"`
	CurrentBoot  string `json:"current_boot"`
	State        string `json:"state"`
}

// Explicit settled recovery can restore a frozen originally running service
// after a later host boot. Each new boot owns a separate durable start intent;
// a missing acknowledgement on that boot never admits another start.
func (p NativeCoreCheckpoint) resumeRecoveredPower(ctx context.Context, j CoreJournal, c CoreCheckpointContainer, actual coreCompletionContainer, observeOnly bool) (coreCompletionContainer, error) {
	if p.recoveryCurrentBoot == "" {
		return actual, nil
	}
	if len(p.recoveryPreviousBoot) != 36 || len(p.recoveryCurrentBoot) != 36 || p.recoveryPreviousBoot == p.recoveryCurrentBoot || j.Phase != "recovering" || !c.Running || !coreContainerName.MatchString(c.Name) {
		return actual, fmt.Errorf("distinct settled recovery boot required")
	}
	if err := p.verifyReservation(j); err != nil {
		return actual, err
	}
	machine, err := p.observeMachine()
	if err != nil || machine != j.Previous.Machine {
		return actual, fmt.Errorf("recovery reboot machine changed")
	}
	owned := func(a coreCompletionContainer) bool {
		return corepart.IdentityOf(a.Config) == c.UUID && a.Config["user.youeye.core-request"] == j.RequestID && a.Config["boot.autostart"] == "false" && (a.Status == "Stopped" || a.Status == "Running")
	}
	if !owned(actual) {
		return actual, fmt.Errorf("recovery reboot container ownership changed")
	}
	path := filepath.Join(filepath.Dir(p.recordPath(j.RequestID)), fmt.Sprintf("reboot-%x-%s.json", sha256.Sum256([]byte(p.recoveryCurrentBoot)), c.Name))
	unlock, err := lockCoreRunner(path + ".lock")
	if err != nil {
		return actual, err
	}
	defer unlock()
	expected := coreRecoveredBoot{Schema: "youeye.core-recovery-boot.v1", Request: j.RequestID, Manifest: j.ManifestSHA256, Name: c.Name, UUID: c.UUID, PreviousBoot: p.recoveryPreviousBoot, CurrentBoot: p.recoveryCurrentBoot, State: "requested"}
	raw, err := ReadCoreState(path, 4096)
	retained := false
	if err == nil {
		var receipt coreRecoveredBoot
		if json.Unmarshal(raw, &receipt) != nil {
			return actual, fmt.Errorf("invalid recovery reboot receipt")
		}
		expected.State = receipt.State
		if expected != receipt || (receipt.State != "requested" && receipt.State != "running") {
			return actual, fmt.Errorf("recovery reboot receipt changed")
		}
		retained = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return actual, err
	}
	save := func(state string) error {
		expected.State = state
		b, e := json.Marshal(expected)
		if e != nil {
			return e
		}
		return atomicWrite(path, b, 0600)
	}
	if actual.Status == "Stopped" {
		if retained || observeOnly {
			return actual, fmt.Errorf("recovery reboot start uncertain or unrequested; replay refused")
		}
		if err = p.requireProviderSettled(ctx); err != nil {
			return actual, err
		}
		if err = save("requested"); err != nil {
			return actual, err
		}
		_, _ = p.capture(ctx, "incus", "start", c.Name)
		actual, err = p.completionContainer(ctx, c)
		if err != nil {
			return actual, err
		}
		retained = true
	}
	if !owned(actual) || actual.Status != "Running" {
		return actual, fmt.Errorf("recovery reboot lacks owned running observation")
	}
	if retained {
		err = save("running")
	}
	return actual, err
}
