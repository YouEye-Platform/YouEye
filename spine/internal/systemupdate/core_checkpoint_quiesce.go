package systemupdate

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// CoreRootCheckpoint is a container root snapshot an earlier line took; core parts are replaced, never snapshotted,
// so a record of this line has none.
type CoreRootCheckpoint struct {
	RestoreState      string `json:"restore_state,omitempty"`
	Container         string `json:"container"`
	Snapshot          string `json:"snapshot"`
	State             string `json:"state"`
	ObservationSHA256 string `json:"observation_sha256,omitempty"`
}

type NativeCoreCheckpointRecord struct {
	DNSBindings           []CoreDNSBinding         `json:"dns_bindings,omitempty"`
	PowerRestores         []CorePowerRestore       `json:"power_restores,omitempty"`
	RecoveryPowerRestores []CorePowerRestore       `json:"recovery_power_restores,omitempty"`
	CompletionState       string                   `json:"completion_state,omitempty"`
	FileRestores          []CoreFileRestore        `json:"file_restores,omitempty"`
	Schema                string                   `json:"schema"`
	Inventory             CoreCheckpointInventory  `json:"inventory"`
	Phase                 string                   `json:"phase"`
	Databases             []CoreCheckpointDatabase `json:"databases,omitempty"`
	Roots                 []CoreRootCheckpoint     `json:"roots,omitempty"`
	FileSnapshots         []CoreFilesCheckpoint    `json:"file_snapshots,omitempty"`
}

func (p NativeCoreCheckpoint) recordPath(requestID string) string {
	return filepath.Join(p.Root, "checkpoints", fmt.Sprintf("%x", sha256.Sum256([]byte(requestID))), "checkpoint.json")
}

func (p NativeCoreCheckpoint) saveRecord(record NativeCoreCheckpointRecord) error {
	if !filepath.IsAbs(p.Root) || !coreRequestPattern.MatchString(record.Inventory.RequestID) {
		return fmt.Errorf("protected checkpoint identity required")
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return atomicWrite(p.recordPath(record.Inventory.RequestID), raw, 0600)
}

func (p NativeCoreCheckpoint) Read(j CoreJournal) (NativeCoreCheckpointRecord, error) {
	var record NativeCoreCheckpointRecord
	raw, err := ReadCoreState(p.recordPath(j.RequestID), 4<<20)
	if err != nil {
		return record, err
	}
	if json.Unmarshal(raw, &record) != nil || record.Schema != "youeye.core-checkpoint.v1" || record.Inventory.RequestID != j.RequestID || record.Inventory.ManifestSHA256 != j.ManifestSHA256 || record.Inventory.Machine != j.Previous.Machine {
		return record, fmt.Errorf("retained checkpoint identity differs from core request")
	}
	if !coreContainerName.MatchString(record.Inventory.Bridge) || len(record.Inventory.IngressPorts) == 0 {
		return record, fmt.Errorf("retained checkpoint ingress scope is invalid")
	}
	return record, nil
}

// Quiesce persists the original power intent before touching it. Repeating this
// method only reconciles idempotent holds/stops on the same UUIDs; it never runs
// migrations, restores a database or infers that a missing process is settled.
func (p NativeCoreCheckpoint) Quiesce(ctx context.Context, j CoreJournal) (NativeCoreCheckpointRecord, error) {
	current, err := (CoreManager{Root: p.Root}).Read()
	if err != nil || current.RequestID != j.RequestID || current.ManifestSHA256 != j.ManifestSHA256 || current.Phase != "applying" || (current.RestartRequired && !current.ActivationRequested) {
		return NativeCoreCheckpointRecord{}, fmt.Errorf("native checkpoint requires the coordinator's active activation step")
	}
	j = current
	checkpointStarted := false
	for _, s := range current.Steps {
		if s.Name == "checkpoint" && s.State == "started" {
			checkpointStarted = true
		}
	}
	if !checkpointStarted {
		return NativeCoreCheckpointRecord{}, fmt.Errorf("coordinator checkpoint action is not active")
	}
	record, err := p.Read(j)
	created := false
	if errors.Is(err, os.ErrNotExist) {
		inventory, err := p.Inspect(ctx, j)
		if err != nil {
			return record, p.unappliedQuiesce(j, false, err)
		}
		record = NativeCoreCheckpointRecord{Schema: "youeye.core-checkpoint.v1", Inventory: inventory, Phase: "prepared"}
		if err := p.saveRecord(record); err != nil {
			return record, err
		}
		created = true
	} else if err != nil {
		return record, err
	}
	if record.Phase != "prepared" && record.Phase != "quiescing" && record.Phase != "quiesced" {
		return record, fmt.Errorf("checkpoint has advanced beyond writer closure")
	}
	// Up to the "quiescing" record below, everything only reads: a failure there changed nothing.
	unapplied := func(err error) error {
		if record.Phase != "prepared" {
			return err
		}
		return p.unappliedQuiesce(j, created, err)
	}
	if err := p.verifyReservation(j); err != nil {
		return record, unapplied(err)
	}
	machine, err := p.observeMachine()
	if err != nil || machine != record.Inventory.Machine {
		return record, unapplied(fmt.Errorf("native machine changed before writer closure"))
	}
	if err := p.verifyContainerIdentities(ctx, record.Inventory, false); err != nil {
		return record, unapplied(err)
	}
	if err := p.verifyAppInventory(record.Inventory, "application ownership changed before checkpoint"); err != nil {
		return record, unapplied(err)
	}
	record.Phase = "quiescing"
	if err := p.saveRecord(record); err != nil {
		return record, err
	}
	if err := p.closeCheckpointWriters(ctx, j, record.Inventory); err != nil {
		return record, err
	}
	databases, err := p.InspectDatabases(ctx)
	if err != nil {
		return record, err
	}
	record.Databases, record.Phase = databases, "quiesced"
	return record, p.saveRecord(record)
}

// errCoreCheckpointUnapplied: Quiesce stopped before its first effect, and the record it had written for this
// request is gone again (or was never written). Nothing was stopped, held or closed.
var errCoreCheckpointUnapplied = errors.New("the checkpoint stopped before it changed anything")

// unappliedQuiesce answers a Quiesce that failed before its first effect. The record this call wrote ("prepared",
// an inventory only) is removed with its directory, so that the request carries no checkpoint record and its
// cancellation can verify that (requireNoCheckpointRecord). A record this call did not write, or a directory that
// holds anything else, is left: the failure then stays the plain error, and recovery decides as before.
func (p NativeCoreCheckpoint) unappliedQuiesce(j CoreJournal, created bool, cause error) error {
	dir := filepath.Dir(p.recordPath(j.RequestID))
	if created {
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != 1 || entries[0].Name() != filepath.Base(p.recordPath(j.RequestID)) {
			return cause
		}
		if os.Remove(p.recordPath(j.RequestID)) != nil || os.Remove(dir) != nil || syncDirectory(filepath.Dir(dir)) != nil {
			return cause
		}
	} else if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
		return cause
	}
	return fmt.Errorf("%w: %w", errCoreCheckpointUnapplied, cause)
}

// requireNoCheckpointRecord: Quiesce saves the record before its first effect (ingress gate, power holds, stops,
// snapshots), and the recovery fence saves one before closing writers; the ingress rules, power lock and reboot
// markers live beside it. An absent per-request checkpoint directory therefore means no writer was touched for this
// request. Anything present or unreadable there keeps the request on paired recovery.
func (p NativeCoreCheckpoint) requireNoCheckpointRecord(j CoreJournal) error {
	if !filepath.IsAbs(p.Root) || !coreRequestPattern.MatchString(j.RequestID) {
		return fmt.Errorf("protected checkpoint identity required")
	}
	if _, err := os.Lstat(filepath.Dir(p.recordPath(j.RequestID))); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("a checkpoint record exists; paired recovery is required")
	}
	return nil
}

func (p NativeCoreCheckpoint) verifyReservation(j CoreJournal) error {
	r, err := (CoreLifecycleBarrier{Root: filepath.Join(p.DataRoot, "state", "app-updates")}).Read()
	if err != nil || r.RequestID != j.RequestID || r.ManifestSHA256 != j.ManifestSHA256 {
		return fmt.Errorf("core checkpoint no longer owns lifecycle reservation")
	}
	return nil
}

// errCoreContainerBetweenStates: the container is the recorded one, neither running nor stopped.
var errCoreContainerBetweenStates = errors.New("core container identity or state changed")

func (p NativeCoreCheckpoint) containerRunning(ctx context.Context, c CoreCheckpointContainer) (bool, error) {
	raw, err := p.capture(ctx, "incus", "query", "/1.0/instances/"+c.Name)
	if err != nil {
		return false, err
	}
	var actual struct {
		Config map[string]string `json:"config"`
		Status string            `json:"status"`
	}
	if json.Unmarshal(raw, &actual) != nil || corepart.IdentityOf(actual.Config) != c.UUID {
		return false, fmt.Errorf("core container identity or state changed")
	}
	if actual.Status != "Running" && actual.Status != "Stopped" {
		if !p.fenceUnapplied || c.Name == "youeye-postgres" || isCorePart(c.Name) {
			return false, errCoreContainerBetweenStates
		}
		// An app container an earlier try of this fence left between states (fenceUnapplied): stopped again.
		return true, nil
	}
	return actual.Status == "Running", nil
}

func (p NativeCoreCheckpoint) verifyContainerIdentities(ctx context.Context, inventory CoreCheckpointInventory, stopped bool) error {
	return p.verifyContainerIdentitiesWith(ctx, inventory, stopped, false)
}

// verifyContainerIdentitiesWith: postgresMayBeStopped accepts a stopped youeye-postgres (the recovery fence of a
// request whose PostgreSQL move may have stopped it; recovery-postgres starts it again).
func (p NativeCoreCheckpoint) verifyContainerIdentitiesWith(ctx context.Context, inventory CoreCheckpointInventory, stopped, postgresMayBeStopped bool) error {
	raw, err := p.capture(ctx, "incus", "list", "--format=json")
	if err != nil {
		return err
	}
	var actual []struct {
		Name            string                       `json:"name"`
		Status          string                       `json:"status"`
		Config          map[string]string            `json:"config"`
		ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
	}
	if json.Unmarshal(raw, &actual) != nil {
		return fmt.Errorf("native writer inventory changed")
	}
	// A core part's old container, kept by its replacement (corepart.Replace) until the update commits or the
	// recovery fence gives it its name back, is not a writer of its own: the new container carries its identity.
	// YouEye AI's, left stopped by an update of it the Control Panel has not settled, is not one either, nor is
	// youeye-api's, left stopped by a replacement Spine has not settled (Inspect, keptPreviousOwner).
	kept := actual[:0]
	for _, c := range actual {
		if corepart.IsPrevious(c.Name) {
			base := strings.TrimSuffix(c.Name, corepart.PreviousSuffix)
			if base != corepart.Control && base != corepart.Identity && base != corepart.UI && keptPreviousOwner(c.Name) == "" {
				return fmt.Errorf("native writer inventory changed")
			}
			if c.Status != "Stopped" {
				return fmt.Errorf("native writer closure is incomplete")
			}
			continue
		}
		kept = append(kept, c)
	}
	actual = kept
	if len(actual) != len(inventory.Containers) {
		return fmt.Errorf("native writer inventory changed")
	}
	expected := map[string]CoreCheckpointContainer{}
	for _, c := range inventory.Containers {
		expected[c.Name] = c
	}
	seen := map[string]bool{}
	for _, c := range actual {
		old, ok := expected[c.Name]
		if !ok || seen[c.Name] || corepart.IdentityOf(c.Config) != old.UUID {
			return fmt.Errorf("native container identity changed")
		}
		seen[c.Name] = true
		if old.RootPool != "" {
			pool, err := coreRootPool(c.ExpandedDevices)
			if err != nil || pool != old.RootPool {
				return fmt.Errorf("native root storage identity changed")
			}
		}
		owner := c.Config["user.youeye.core-request"]
		if owner != "" && (owner != inventory.RequestID || old.Kept) {
			// A kept container never carries the request's hold (closeCheckpointWriters).
			return fmt.Errorf("native container acquired foreign maintenance")
		}
		if old.Kept {
			// Left alone by the checkpoint: only its identity and the absence of a hold count. It may stop or start
			// by itself (a power cut, its own shutdown), so any power state, a passing one included, is accepted.
			continue
		}
		if c.Status != "Running" && c.Status != "Stopped" {
			// An app container the recovery fence could not stop, of a checkpoint that never activated, may stay in
			// such a state (Error, Frozen): during the fence it is one more writer to stop (fenceUnapplied), and
			// after a fence that left it open it stays as it is while the box opens again (coreFenceLeftOpen).
			if stopped || c.Name == "youeye-postgres" || isCorePart(c.Name) || (!p.fenceUnapplied && !p.fenceLeftOpenFor(inventory.RequestID)) {
				return fmt.Errorf("native container state is unsettled")
			}
			continue
		}
		if c.Name == "youeye-postgres" {
			if c.Status != "Running" && !postgresMayBeStopped {
				return fmt.Errorf("shared PostgreSQL is not running")
			}
			continue
		}
		if stopped && (c.Status != "Stopped" || c.Config["boot.autostart"] != "false" || owner != inventory.RequestID) {
			return fmt.Errorf("native writer closure is incomplete")
		}
	}
	return nil
}

func (p NativeCoreCheckpoint) CloseIngress(ctx context.Context, inventory CoreCheckpointInventory) error {
	if !coreRequestPattern.MatchString(inventory.RequestID) || !validSHA256(inventory.ManifestSHA256) || !coreContainerName.MatchString(inventory.Bridge) || len(inventory.IngressPorts) == 0 {
		return fmt.Errorf("exact ingress maintenance scope required")
	}
	raw, err := p.capture(ctx, "nft", "--json", "list", "tables")
	if err != nil {
		return err
	}
	var tables struct {
		NFTables []struct {
			Table *struct {
				Family  string `json:"family"`
				Name    string `json:"name"`
				Comment string `json:"comment"`
			} `json:"table"`
		} `json:"nftables"`
	}
	if json.Unmarshal(raw, &tables) != nil {
		return fmt.Errorf("native ingress ownership is unreadable")
	}
	comment := "youeye-core:" + fmt.Sprintf("%x", sha256.Sum256([]byte(inventory.RequestID)))
	prefix := ""
	for _, item := range tables.NFTables {
		if item.Table != nil && item.Table.Family == "inet" && item.Table.Name == "youeye_core_gate" {
			if item.Table.Comment != comment {
				return fmt.Errorf("foreign ingress maintenance table exists")
			}
			prefix = "delete table inet youeye_core_gate\n"
		}
	}
	ports := []string{}
	for _, port := range inventory.IngressPorts {
		if port == 0 {
			return fmt.Errorf("invalid maintenance ingress port")
		}
		ports = append(ports, strconv.Itoa(int(port)))
	}
	rules := prefix + fmt.Sprintf("table inet youeye_core_gate {\n comment %q\n chain input {\n type filter hook input priority -220; policy accept;\n iifname \"lo\" accept\n iifname %q accept\n tcp dport { %s } drop\n }\n}\n", comment, inventory.Bridge, strings.Join(ports, ", "))
	file := filepath.Join(filepath.Dir(p.recordPath(inventory.RequestID)), "ingress.nft")
	if err := atomicWrite(file, []byte(rules), 0600); err != nil {
		return err
	}
	_, err = p.capture(ctx, "nft", "-f", file)
	return err
}

// closeCheckpointWriters is shared by activation and recovery. Callers verify
// coordinator authority, current identities and lifecycle exclusion first.
// A kept container (see CoreCheckpointContainer.Kept) gets no label, no
// autostart change, no hold and no stop; the ingress gate covers it as before.
// coreWriterStopError: fenced containers that did not stop, even by force, or that Incus would not let be held
// (labelled, autostart off) even then. Only the recovery fence's last try returns it (leaveWritersOpen), once every other container is held and stopped:
// Names lists each that did not stop, in the order tried; the error is the first one's.
type coreWriterStopError struct {
	Names []string
	err   error
}

func (e *coreWriterStopError) Error() string { return e.err.Error() }
func (e *coreWriterStopError) Unwrap() error { return e.err }

// coreHoldTries and coreHoldPause: how often a container's hold is set again after its stop, and the pause between.
// Incus may still be finishing the stop it was busy with.
const coreHoldTries = 5

var coreHoldPause = 2 * time.Second

// holdWriter labels one fenced container for this request and turns its autostart off. Incus refuses both while it
// still works on the container: a stop asked before that has not ended (an app that ignores its stop, a client that
// went away) goes on in Incus. The container is then looked at and, when it still runs, stopped the way any writer is
// (stopWriter: by force when it is an app's, or on the fence's last try), and both are set again. The first refusal
// is the answer when nothing helps.
func (p NativeCoreCheckpoint) holdWriter(ctx context.Context, j CoreJournal, c CoreCheckpointContainer) error {
	hold := func() error {
		if _, err := p.capture(ctx, "incus", "config", "set", c.Name, "user.youeye.core-request", j.RequestID); err != nil {
			return err
		}
		_, err := p.capture(ctx, "incus", "config", "set", c.Name, "boot.autostart", "false")
		return err
	}
	refused := hold()
	if refused == nil || !errors.Is(refused, errCoreNativeCommand) {
		return refused
	}
	running, err := p.containerRunning(ctx, c)
	if errors.Is(err, errCoreContainerBetweenStates) {
		return refused // Incus is still at it; its refusal is what the fence tries again
	}
	if err != nil {
		return err
	}
	if running {
		coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("%s could not be held (%v) and still runs; stopping it first", c.Name, refused))
		if err := p.stopWriter(ctx, c.Name); err != nil {
			return err
		}
	}
	for try := 1; ; try++ {
		if err := hold(); err == nil {
			return nil
		} else if !errors.Is(err, errCoreNativeCommand) {
			return err
		}
		if try >= coreHoldTries {
			return refused
		}
		timer := time.NewTimer(coreHoldPause)
		select {
		case <-ctx.Done():
			timer.Stop()
			return refused
		case <-timer.C:
		}
	}
}

// coreWriterHeld: the container carries this request's hold (its label, autostart off), as every fenced one does. A
// container the recovery fence could neither stop nor hold (holdWriter) carries none, or only the label, while its
// autostart is still its own; that is accepted only after a fence that left writers open (coreFenceLeftOpen).
func coreWriterHeld(j CoreJournal, c CoreCheckpointContainer, config map[string]string) bool {
	owner := config["user.youeye.core-request"]
	if owner == j.RequestID && config["boot.autostart"] == "false" {
		return true
	}
	return (owner == "" || owner == j.RequestID) && coreOriginalAutostart(config, c) && coreFenceLeftOpen(j)
}

func (p NativeCoreCheckpoint) closeCheckpointWriters(ctx context.Context, j CoreJournal, inventory CoreCheckpointInventory) error {
	if err := p.CloseIngress(ctx, inventory); err != nil {
		return err
	}
	var stopErr *coreWriterStopError
	for _, c := range inventory.Containers {
		if c.Name == "youeye-postgres" || c.Kept {
			continue
		}
		if err := p.verifyReservation(j); err != nil {
			return err
		}
		if err := p.holdWriter(ctx, j, c); err != nil {
			if !p.leaveWritersOpen || !errors.Is(err, errCoreNativeCommand) {
				return err
			}
			if stopErr == nil {
				stopErr = &coreWriterStopError{err: err}
			}
			stopErr.Names = append(stopErr.Names, c.Name)
			continue
		}
		running, err := p.containerRunning(ctx, c)
		if err != nil {
			return err
		}
		// Query before each stop: stopped intent is preserved, not implemented by
		// starting a container just so it can be stopped again.
		if running {
			if err := p.stopWriter(ctx, c.Name); err != nil {
				if !p.leaveWritersOpen {
					return err
				}
				// The fence's last try (see Fence): the others are still held and stopped, so that only those that
				// did not stop are left open; the first failure is the answer.
				if stopErr == nil {
					stopErr = &coreWriterStopError{err: err}
				}
				stopErr.Names = append(stopErr.Names, c.Name)
			}
		}
	}
	if stopErr != nil {
		return stopErr
	}
	// In a recovery, a PostgreSQL move of this request may have left youeye-postgres stopped (see Fence).
	if err := p.verifyContainerIdentitiesWith(ctx, inventory, true, p.postgresMoveMayHaveStopped(j)); err != nil {
		return err
	}
	return nil
}
