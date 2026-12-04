package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// postgresStoppedRecovery is a recovery of a request whose PostgreSQL move left youeye-postgres stopped: the fence,
// then recovery-postgres, against one fake box.
type postgresStoppedRecovery struct {
	p        NativeCoreCheckpoint
	j        CoreJournal
	runner   CoreSystemdRunner
	status   string
	base     string
	sqlAsked bool
}

func newPostgresStoppedRecovery(t *testing.T, record map[string]any, files map[string]string, base string) *postgresStoppedRecovery {
	t.Helper()
	p, j := abortedCheckpointFixture(t)
	j.PostgresMove = true
	j.RecoverySteps = nil
	for _, name := range coreRecoveryNames(j) {
		step := CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "pending"}
		if name == "recovery-fence" {
			step.State = "started"
		}
		j.RecoverySteps = append(j.RecoverySteps, step)
	}
	if err := (CoreManager{Root: p.Root}).saveCore(&j); err != nil {
		t.Fatal(err)
	}
	root := corePostgresRoot(p.DataRoot)
	for dir, version := range files {
		if err := os.MkdirAll(filepath.Join(root, dir), 0700); err != nil {
			t.Fatal(err)
		}
		if version != "" {
			if err := os.WriteFile(filepath.Join(root, dir, "PG_VERSION"), []byte(version+"\n"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if record != nil {
		writePostgresMoveFixture(t, p.DataRoot, j.RequestID, record)
	}
	r := &postgresStoppedRecovery{p: p, j: j, status: "Stopped", base: base}
	native := p.Capture
	r.p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		line := strings.Join(args, " ")
		switch {
		case program == "nft" && args[0] == "--json":
			return []byte(`{"nftables":[]}`), nil
		case program == "nft":
			return nil, nil
		case program != "incus":
		case strings.HasPrefix(line, "query /1.0/operations?recursion=1"):
			return []byte(coreProviderResponse(`{}`)), nil
		case args[0] == "config" && args[1] == "set":
			return nil, nil
		case line == "list --format=json":
			raw, err := native(ctx, program, args...)
			if err != nil {
				return nil, err
			}
			var rows []map[string]any
			if err := json.Unmarshal(raw, &rows); err != nil {
				return nil, err
			}
			for _, row := range rows {
				if row["name"] == "youeye-postgres" {
					row["status"] = r.status
				}
			}
			return json.Marshal(rows)
		case line == "query /1.0/instances/youeye-postgres":
			return json.Marshal(map[string]any{"architecture": "x86_64", "status": r.status, "profiles": []string{"default"},
				"config":  map[string]string{"volatile.base_image": r.base, "volatile.uuid": "fixture-youeye-postgres"},
				"devices": map[string]any{}})
		case strings.HasPrefix(line, "query /1.0/instances/"):
			return json.Marshal(map[string]any{"status": "Stopped", "config": map[string]string{"volatile.uuid": "fixture-" + strings.TrimPrefix(line, "query /1.0/instances/")}})
		case args[0] == "exec" && args[1] == "youeye-postgres" && strings.Contains(line, "pg_isready"):
			if r.status != "Running" {
				return nil, fmt.Errorf("not running")
			}
			return nil, nil
		case args[0] == "exec" && args[1] == "youeye-postgres":
			if r.status != "Running" {
				r.sqlAsked = true
				return nil, fmt.Errorf("PostgreSQL is stopped")
			}
		case strings.HasPrefix(line, "stop youeye-postgres"):
			r.status = "Stopped"
			return nil, nil
		case strings.HasPrefix(line, "rebuild "):
			if r.status != "Stopped" {
				t.Fatal("rebuilt a running youeye-postgres")
			}
			r.base = args[1]
			return nil, nil
		case line == "start youeye-postgres":
			r.status = "Running"
			return nil, nil
		}
		return native(ctx, program, args...)
	}
	r.p.RestoreStream = func(_ context.Context, input io.Reader, program string, args ...string) error {
		if program != "incus" || strings.Join(args, " ") != "config edit youeye-postgres" {
			t.Fatalf("unexpected restore %s %v", program, args)
		}
		_, err := io.Copy(io.Discard, input)
		return err
	}
	r.runner = CoreSystemdRunner{Root: p.Root, Executable: "/usr/local/bin/youeye", CgroupRoot: t.TempDir(), BootID: func() (string, error) { return "fixture-boot", nil }, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		if program != "systemctl" || len(args) != 3 || args[0] != "show" {
			return nil, fmt.Errorf("unexpected native effect")
		}
		return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
	}}
	return r
}

func movedPostgresRecord(state, stage string) map[string]any {
	return map[string]any{"state": state, "stage": stage,
		"from":     map[string]any{"major": 17, "version": "17.10", "image": "docker.io/library/postgres@sha256:old", "fingerprint": oldPostgresFingerprint},
		"instance": map[string]any{"config": map[string]string{"environment.PG_MAJOR": "17"}, "devices": map[string]any{}},
	}
}

// A move stops youeye-postgres from its stop to its start, and a Control Panel undo that fails may leave it stopped.
// The recovery's fence accepts that for this request (its SQL writers are closed by definition) and recovery-postgres
// then puts PostgreSQL 17 back and starts it, whatever the stage.
func TestCorePostgresRecoveryFenceAcceptsAPostgresTheMoveStopped(t *testing.T) {
	shortPostgresWaits(t)
	for _, tc := range []struct {
		name, state, stage string
		files              map[string]string
		base               string
	}{
		{"stopped", "started", "stopping", map[string]string{"data": "17"}, oldPostgresFingerprint},
		{"renamed", "started", "renaming", map[string]string{"data": "", "data-17": "17"}, oldPostgresFingerprint},
		{"rebuilt", "started", "rebuilding", map[string]string{"data": "", "data-17": "17"}, newPostgresFingerprint},
		{"not started", "started", "starting", map[string]string{"data": "18", "data-17": "17"}, newPostgresFingerprint},
		{"undo failed at its rebuild", "failed", "undoing", map[string]string{"data": "17"}, newPostgresFingerprint},
		{"undo failed at its start", "failed", "undoing", map[string]string{"data": "17"}, oldPostgresFingerprint},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newPostgresStoppedRecovery(t, movedPostgresRecord(tc.state, tc.stage), tc.files, tc.base)
			evidence, err := r.p.Fence(context.Background(), r.j.RequestID, r.runner)
			if err != nil || !strings.Contains(evidence, "closed SQL writers") {
				t.Fatal("fence:", evidence, err)
			}
			if r.sqlAsked {
				t.Fatal("the fence asked a stopped PostgreSQL")
			}
			evidence, err = r.p.RecoverPostgres(context.Background(), r.j)
			if err != nil || !strings.Contains(evidence, "PostgreSQL 17.10 and its files put back") {
				t.Fatal("recovery-postgres:", evidence, err)
			}
			version, _ := os.ReadFile(filepath.Join(corePostgresRoot(r.p.DataRoot), "data", "PG_VERSION"))
			record, _, _ := readCorePostgresMove(r.p.DataRoot, r.j.RequestID)
			if r.status != "Running" || r.base != oldPostgresFingerprint || strings.TrimSpace(string(version)) != "17" || record.State != "rolled-back" {
				t.Fatalf("after recovery: %s %s %q %s", r.status, r.base, version, record.State)
			}
			// The paired restore that follows finds PostgreSQL running with the checkpoint's identity.
			record2, err := r.p.Read(r.j)
			if err != nil {
				t.Fatal(err)
			}
			if err := r.p.verifyContainerIdentities(context.Background(), record2.Inventory, true); err != nil {
				t.Fatal("after recovery-postgres:", err)
			}
		})
	}
}

// Without a move that got past its checks, a stopped PostgreSQL is still refused: nothing of this request stopped it.
func TestCorePostgresRecoveryFenceStillRefusesAStoppedPostgresWithoutAMove(t *testing.T) {
	for _, tc := range []struct {
		name   string
		record map[string]any
	}{
		{"no record", nil},
		{"stopped at its checks", map[string]any{"state": "kept", "stage": "checking"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newPostgresStoppedRecovery(t, tc.record, map[string]string{"data": "17"}, oldPostgresFingerprint)
			if _, err := r.p.Fence(context.Background(), r.j.RequestID, r.runner); err == nil || !strings.Contains(err.Error(), "shared PostgreSQL is not running") {
				t.Fatal("fence accepted a stopped PostgreSQL:", err)
			}
		})
	}
}

// A request whose graph has no move never counts its record.
func TestCorePostgresMoveMayHaveStoppedOnlyInARequestWithTheMove(t *testing.T) {
	data := t.TempDir()
	writePostgresMoveFixture(t, data, "update-1", movedPostgresRecord("started", "stopping"))
	p := NativeCoreCheckpoint{DataRoot: data}
	if !p.postgresMoveMayHaveStopped(CoreJournal{RequestID: "update-1", PostgresMove: true}) {
		t.Fatal("a move that stopped PostgreSQL was not seen")
	}
	if p.postgresMoveMayHaveStopped(CoreJournal{RequestID: "update-1"}) || p.postgresMoveMayHaveStopped(CoreJournal{RequestID: "update-2", PostgresMove: true}) {
		t.Fatal("counted a record that is not this request's move")
	}
}
