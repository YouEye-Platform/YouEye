package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// recoveryStepIndex finds a recovery step by name: the graph differs with
// PostgresMove.
func shortPostgresWaits(t *testing.T) {
	poll, ready := corePostgresMovePoll, corePostgresReadyWait
	corePostgresMovePoll, corePostgresReadyWait = time.Millisecond, 20*time.Millisecond
	t.Cleanup(func() { corePostgresMovePoll, corePostgresReadyWait = poll, ready })
}

func recoveryStepIndex(t *testing.T, j CoreJournal, name string) int {
	t.Helper()
	for i, step := range j.RecoverySteps {
		if step.Name == name {
			return i
		}
	}
	t.Fatalf("no recovery step %s in %v", name, j.RecoverySteps)
	return -1
}

func TestCorePostgresMoveIsInEveryGraphThatInstallsSomething(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	if !j.PostgresMove || !CoreRequestMovesPostgres(j.Previous, j.Target, j.ManifestSHA256) {
		t.Fatal("a service update has no PostgreSQL move")
	}
	want := []string{"verify-members", "checkpoint", "apply-cp", "move-postgres", "apply-ui", "authenticated-health"}
	if got := journalStepNames(j); !reflect.DeepEqual(got, want) {
		t.Fatalf("service graph %v", got)
	}
	if got := coreRecoveryNames(j); !reflect.DeepEqual(got, []string{"recovery-fence", "recovery-postgres", "recovery-paired-restore", "recovery-health"}) {
		t.Fatalf("service recovery %v", got)
	}

	m, _, target = coreJournalFixture(t)
	j = prepareCoreFixture(t, m, spineChangingTarget(target))
	want = []string{"verify-members", "checkpoint", "apply-spine", "apply-cp", "move-postgres", "apply-ui", "authenticated-health"}
	if got := journalStepNames(j); !j.PostgresMove || !reflect.DeepEqual(got, want) {
		t.Fatalf("service+Spine graph %v", got)
	}

	m, _, target = coreJournalFixture(t)
	for i := range target.Members {
		if target.Members[i].Role == "system-root" {
			target.Members[i].Artifact.SHA256 = strings.Repeat("9", 64)
		}
	}
	j = prepareCoreFixture(t, m, target)
	want = []string{"verify-members", "stage-host", "checkpoint", "activate-host", "host-health", "apply-cp", "move-postgres", "apply-ui", "authenticated-health", "commit-host"}
	if got := journalStepNames(j); !j.RestartRequired || !j.PostgresMove || !reflect.DeepEqual(got, want) {
		t.Fatalf("host graph %v", got)
	}
	if got := coreRecoveryNames(j); !reflect.DeepEqual(got, []string{"recovery-fence", "recovery-postgres", "recovery-paired-restore", "recovery-host", "recovery-health"}) {
		t.Fatalf("host recovery %v", got)
	}
}

func TestCorePostgresMoveIsNeverInAnUpdateThatInstallsNothing(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	for i := range target.Members {
		if target.Members[i].Role == "cp" {
			target.Members[i].Artifact.SHA256 = strings.Repeat("c", 64)
		}
	}
	target = promotedCoreFixture(target, "0.5.38")
	j := prepareCoreFixture(t, m, target)
	if !j.MetadataOnly || j.PostgresMove {
		t.Fatalf("promotion: metadata=%v move=%v", j.MetadataOnly, j.PostgresMove)
	}
	// The update check says the same before staging: the offer names no move.
	if CoreRequestMovesPostgres(j.Previous, j.Target, j.ManifestSHA256) || CoreRequestMovesPostgres(j.Previous, j.Previous.Release, j.Previous.ManifestSHA256) {
		t.Fatal("the check offers a move for an update that installs nothing")
	}
	j.PostgresMove = true
	if err := validateCoreSteps(j); err == nil {
		t.Fatal("a promotion accepted a PostgreSQL move")
	}
}

// A journal staged by an older Spine has no flag and its old graph: it is read
// and kept as it was staged, and a flag without its step is refused.
func TestCorePostgresMoveOldJournalKeepsItsGraph(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	old := j
	old.PostgresMove = false
	old.Steps = nil
	for _, name := range coreStepNames(false, false) {
		old.Steps = append(old.Steps, CoreStep{Name: name, RequestID: old.RequestID + "/" + name, State: "pending"})
	}
	if err := m.saveCore(&old); err != nil {
		t.Fatal(err)
	}
	got, err := m.Read()
	if err != nil || got.PostgresMove || !reflect.DeepEqual(journalStepNames(got), coreStepNames(false, false)) {
		t.Fatalf("old journal: %v %v", journalStepNames(got), err)
	}
	if names := coreRecoveryNames(got); names[1] != "recovery-paired-restore" {
		t.Fatalf("old journal recovery %v", names)
	}
	raw, _ := json.Marshal(got)
	if strings.Contains(string(raw), "postgres_move") {
		t.Fatal("an old journal is written with the new field")
	}
	forged := old
	forged.PostgresMove = true
	if err := validateCoreSteps(forged); err == nil {
		t.Fatal("a flag without move-postgres was accepted")
	}
}

type postgresMoveAPIFixture struct {
	posts, gets int
	answer      func(begin bool) (corePostgresMoveReceipt, error)
}

func (f *postgresMoveAPIFixture) ask(_ context.Context, _ CoreJournal, begin bool) (corePostgresMoveReceipt, error) {
	if begin {
		f.posts++
	} else {
		f.gets++
	}
	return f.answer(begin)
}

func writePostgresMoveFixture(t *testing.T, dataRoot, request string, record map[string]any) {
	t.Helper()
	record["schema"], record["request_id"] = "youeye.postgres-move.v1", request
	if _, ok := record["stage"]; !ok {
		record["stage"] = "done"
	}
	raw, _ := json.Marshal(record)
	if err := atomicWrite(filepath.Join(corePostgresMoveDir(dataRoot, request), "move.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func postgresMoveJournal(state string) CoreJournal {
	return CoreJournal{RequestID: "update-1", Phase: "applying", PostgresMove: true, Steps: []CoreStep{
		{Name: "apply-cp", RequestID: "update-1/apply-cp", State: "succeeded"},
		{Name: "move-postgres", RequestID: "update-1/move-postgres", State: state},
	}}
}

func TestCorePostgresMoveStartsOnceAndFollowsTheRecord(t *testing.T) {
	old := corePostgresMovePoll
	corePostgresMovePoll = time.Millisecond
	t.Cleanup(func() { corePostgresMovePoll = old })
	for _, tc := range []struct {
		name, state string
		running     bool
		want        string
		evidence    string
	}{
		{"moved", "moved", false, "succeeded", "moved 17.10 → 18.7"},
		{"kept", "kept", false, "succeeded", "kept PostgreSQL 17"},
		{"failed", "failed", false, "failed", "the undo failed"},
		{"interrupted", "started", false, "failed", "interrupted at restoring"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := t.TempDir()
			api := &postgresMoveAPIFixture{}
			reads := 0
			api.answer = func(begin bool) (corePostgresMoveReceipt, error) {
				if begin {
					writePostgresMoveFixture(t, data, "update-1", map[string]any{"state": "started", "stage": "checking"})
					return corePostgresMoveReceipt{Managed: true, RequestID: "update-1", State: "started", Running: true}, nil
				}
				reads++
				if reads == 1 {
					return corePostgresMoveReceipt{Managed: true, RequestID: "update-1", State: "started", Stage: "checking", Running: true}, nil
				}
				if reads == 2 {
					return corePostgresMoveReceipt{}, errors.New("the Control Panel restarted")
				}
				writePostgresMoveFixture(t, data, "update-1", map[string]any{"state": tc.state, "stage": "restoring", "evidence": tc.evidence})
				return corePostgresMoveReceipt{Managed: true, RequestID: "update-1", State: tc.state, Running: tc.running}, nil
			}
			s := NativeCoreServices{Checkpoint: NativeCoreCheckpoint{DataRoot: data}, PostgresMoveAPI: api.ask}
			got, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), true)
			if err != nil || got.State != tc.want || !strings.Contains(got.Evidence, tc.evidence) {
				t.Fatalf("%+v %v", got, err)
			}
			if api.posts != 1 {
				t.Fatalf("POSTs %d", api.posts)
			}
			// The same step again (a lost acknowledgement): the record is followed, never started again.
			if _, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), true); err != nil || api.posts != 1 {
				t.Fatalf("second run: posts=%d %v", api.posts, err)
			}
			observed, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), false)
			if err != nil || observed.State != tc.want || api.posts != 1 {
				t.Fatalf("observe: %+v posts=%d %v", observed, api.posts, err)
			}
		})
	}
}

// A move that never ends fails the step with its reason before the action child's own limit kills it.
func TestCorePostgresMoveThatNeverEndsFailsWithinTheChildLimit(t *testing.T) {
	if corePostgresMoveWait >= 2*time.Hour {
		t.Fatalf("the wait %s is not inside the child's 2h limit", corePostgresMoveWait)
	}
	shortPostgresWaits(t)
	wait := corePostgresMoveWait
	corePostgresMoveWait = 30 * time.Millisecond
	t.Cleanup(func() { corePostgresMoveWait = wait })
	data := t.TempDir()
	api := &postgresMoveAPIFixture{}
	api.answer = func(begin bool) (corePostgresMoveReceipt, error) {
		if begin {
			writePostgresMoveFixture(t, data, "update-1", map[string]any{"state": "started", "stage": "checking"})
		}
		return corePostgresMoveReceipt{Managed: true, RequestID: "update-1", State: "started", Stage: "restoring", Running: true}, nil
	}
	s := NativeCoreServices{Checkpoint: NativeCoreCheckpoint{DataRoot: data}, PostgresMoveAPI: api.ask}
	got, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), true)
	if err != nil || got.State != "failed" || !strings.Contains(got.Evidence, "did not end within") {
		t.Fatalf("%+v %v", got, err)
	}
}

func TestCorePostgresMoveAnswerMustMatchTheRecord(t *testing.T) {
	old := corePostgresMovePoll
	corePostgresMovePoll = time.Millisecond
	t.Cleanup(func() { corePostgresMovePoll = old })
	data := t.TempDir()
	writePostgresMoveFixture(t, data, "update-1", map[string]any{"state": "started", "stage": "restoring"})
	answers := 0
	api := &postgresMoveAPIFixture{answer: func(bool) (corePostgresMoveReceipt, error) {
		answers++
		if answers == 3 {
			writePostgresMoveFixture(t, data, "update-1", map[string]any{"state": "moved", "evidence": "moved"})
		}
		// The Control Panel says moved before the record does: not believed.
		return corePostgresMoveReceipt{Managed: true, RequestID: "update-1", State: "moved", Running: false}, nil
	}}
	s := NativeCoreServices{Checkpoint: NativeCoreCheckpoint{DataRoot: data}, PostgresMoveAPI: api.ask}
	got, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), true)
	if err != nil || got.State != "succeeded" || answers != 3 || api.posts != 0 {
		t.Fatalf("%+v answers=%d posts=%d %v", got, answers, api.posts, err)
	}
	api.answer = func(bool) (corePostgresMoveReceipt, error) {
		return corePostgresMoveReceipt{Managed: true, RequestID: "update-2", State: "moved"}, nil
	}
	if _, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), true); err == nil {
		t.Fatal("accepted an answer about another request")
	}
}

func TestCorePostgresMoveWithAnOlderControlPanelMovesNothing(t *testing.T) {
	data := t.TempDir()
	api := &postgresMoveAPIFixture{answer: func(bool) (corePostgresMoveReceipt, error) {
		return corePostgresMoveReceipt{}, errCorePostgresNoMover
	}}
	s := NativeCoreServices{Checkpoint: NativeCoreCheckpoint{DataRoot: data}, PostgresMoveAPI: api.ask}
	got, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), true)
	if err != nil || got.State != "succeeded" || !strings.Contains(got.Evidence, "does not move it") {
		t.Fatalf("%+v %v", got, err)
	}
	if got, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), false); err != nil || got.State != "succeeded" {
		t.Fatalf("observe: %+v %v", got, err)
	}
}

func TestCorePostgresMoveObserveNeverStartsAndNeedsTheActiveStep(t *testing.T) {
	data := t.TempDir()
	api := &postgresMoveAPIFixture{answer: func(begin bool) (corePostgresMoveReceipt, error) {
		if begin {
			t.Fatal("observation started the move")
		}
		return corePostgresMoveReceipt{Managed: true, RequestID: "update-1", State: "absent"}, nil
	}}
	s := NativeCoreServices{Checkpoint: NativeCoreCheckpoint{DataRoot: data}, PostgresMoveAPI: api.ask}
	if got, err := s.MovePostgres(context.Background(), postgresMoveJournal("started"), false); err != nil || got.State != "unknown" {
		t.Fatalf("no record: %+v %v", got, err)
	}
	if _, err := s.MovePostgres(context.Background(), postgresMoveJournal("pending"), true); err == nil {
		t.Fatal("moved without the started step")
	}
	j := postgresMoveJournal("started")
	j.PostgresMove = false
	if _, err := s.MovePostgres(context.Background(), j, true); err == nil {
		t.Fatal("moved in a request without the move")
	}
	if api.posts != 0 {
		t.Fatal("POSTed", api.posts)
	}
}

// postgresUndoFixture is youeye-postgres in Incus as the undo sees it.
type postgresUndoFixture struct {
	t        *testing.T
	data     string
	status   string
	base     string
	devices  map[string]map[string]string
	config   map[string]string
	effects  []string
	failNext string
	ready    bool
}

func (f *postgresUndoFixture) capture(_ context.Context, program string, args ...string) ([]byte, error) {
	if program != "incus" {
		f.t.Fatalf("unexpected program %s", program)
	}
	line := strings.Join(args, " ")
	if f.failNext != "" && strings.HasPrefix(line, f.failNext) {
		f.failNext = ""
		return nil, fmt.Errorf("fixture: %s failed", line)
	}
	switch {
	case line == "query /1.0/instances/youeye-postgres":
		config := map[string]string{"volatile.base_image": f.base, "volatile.uuid": "fixture-uuid"}
		for k, v := range f.config {
			config[k] = v
		}
		return json.Marshal(map[string]any{"architecture": "x86_64", "config": config, "devices": f.devices, "profiles": []string{"default"}, "status": f.status})
	case strings.HasPrefix(line, "stop youeye-postgres"):
		f.status = "Stopped"
	case strings.HasPrefix(line, "rebuild "):
		if f.status != "Stopped" {
			f.t.Fatal("rebuilt a running container")
		}
		f.base = args[1]
	case line == "start youeye-postgres":
		f.status = "Running"
	case strings.HasPrefix(line, "exec youeye-postgres --mode=non-interactive -- pg_isready"):
		if f.status != "Running" || !f.ready {
			return nil, fmt.Errorf("not ready")
		}
	default:
		f.t.Fatalf("unexpected incus %s", line)
	}
	f.effects = append(f.effects, args[0])
	return nil, nil
}

func (f *postgresUndoFixture) edit(_ context.Context, input io.Reader, program string, args ...string) error {
	if program != "incus" || strings.Join(args, " ") != "config edit youeye-postgres" {
		f.t.Fatalf("unexpected input command %s %v", program, args)
	}
	var put struct {
		Config  map[string]string            `json:"config"`
		Devices map[string]map[string]string `json:"devices"`
	}
	if err := json.NewDecoder(input).Decode(&put); err != nil {
		f.t.Fatal(err)
	}
	if put.Config["volatile.base_image"] != f.base || put.Config["volatile.uuid"] != "fixture-uuid" {
		f.t.Fatalf("volatile keys were not kept: %v", put.Config)
	}
	f.config = map[string]string{}
	for k, v := range put.Config {
		if !strings.HasPrefix(k, "volatile.") {
			f.config[k] = v
		}
	}
	f.devices = put.Devices
	f.effects = append(f.effects, "edit")
	return nil
}

const (
	oldPostgresFingerprint = "1111111111111111111111111111111111111111111111111111111111111111"
	newPostgresFingerprint = "2222222222222222222222222222222222222222222222222222222222222222"
)

func newPostgresUndoFixture(t *testing.T, state, stage string) (*postgresUndoFixture, NativeCoreCheckpoint, CoreJournal) {
	t.Helper()
	data := t.TempDir()
	root := filepath.Join(data, "postgres")
	for dir, version := range map[string]string{"data": "18", "data-17": "17"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, dir, "PG_VERSION"), []byte(version+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	volume := map[string]string{"type": "disk", "source": "/var/lib/youeye/postgres/data", "path": "/var/lib/postgresql/data", "shift": "true"}
	writePostgresMoveFixture(t, data, "update-1", map[string]any{"state": state, "stage": stage,
		"from":     map[string]any{"major": 17, "version": "17.10", "image": "docker.io/library/postgres@sha256:old", "fingerprint": oldPostgresFingerprint},
		"instance": map[string]any{"config": map[string]string{"environment.PG_MAJOR": "17", "image.version": "17.10"}, "devices": map[string]any{"volume0": volume, "eth0": map[string]string{"type": "nic", "network": "incusbr0"}}},
	})
	if err := os.WriteFile(corePostgresPausePath(data), []byte("update-1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	f := &postgresUndoFixture{t: t, data: data, status: "Running", base: newPostgresFingerprint, ready: true,
		config:  map[string]string{"environment.PG_MAJOR": "18", "image.version": "18.7"},
		devices: map[string]map[string]string{"volume0": volume, "eth0": {"type": "nic", "network": "incusbr0"}, "youeye-pg-move": {"type": "disk", "source": "/var/lib/youeye/postgres/upgrade/x", "path": "/var/lib/youeye-pg-move"}},
	}
	p := NativeCoreCheckpoint{DataRoot: data, Capture: f.capture, RestoreStream: f.edit}
	return f, p, CoreJournal{RequestID: "update-1", PostgresMove: true}
}

func TestCorePostgresRecoveryPutsTheOldFilesAndImageBack(t *testing.T) {
	shortPostgresWaits(t)
	f, p, j := newPostgresUndoFixture(t, "moved", "done")
	evidence, err := p.RecoverPostgres(context.Background(), j)
	if err != nil || !strings.Contains(evidence, "PostgreSQL 17.10 and its files put back") {
		t.Fatal(evidence, err)
	}
	if want := []string{"stop", "rebuild", "edit", "start", "exec"}; !reflect.DeepEqual(f.effects, want) {
		t.Fatalf("effects %v", f.effects)
	}
	if f.base != oldPostgresFingerprint || f.status != "Running" || f.config["environment.PG_MAJOR"] != "17" {
		t.Fatalf("container %s %s %v", f.base, f.status, f.config)
	}
	if _, ok := f.devices["youeye-pg-move"]; ok || f.devices["volume0"] == nil {
		t.Fatalf("devices %v", f.devices)
	}
	version, _ := os.ReadFile(filepath.Join(f.data, "postgres", "data", "PG_VERSION"))
	if strings.TrimSpace(string(version)) != "17" {
		t.Fatal("data is", string(version))
	}
	if _, err := os.Stat(filepath.Join(f.data, "postgres", "data-17")); !os.IsNotExist(err) {
		t.Fatal("data-17 left", err)
	}
	if _, err := os.Stat(corePostgresPausePath(f.data)); !os.IsNotExist(err) {
		t.Fatal("pause left", err)
	}
	record, _, err := readCorePostgresMove(f.data, "update-1")
	if err != nil || record.State != "rolled-back" {
		t.Fatal(record.State, err)
	}
	// Again (a lost acknowledgement): nothing to do, nothing done.
	f.effects = nil
	evidence, err = p.RecoverPostgres(context.Background(), j)
	if err != nil || len(f.effects) != 0 || !strings.Contains(evidence, "unchanged") {
		t.Fatal(evidence, f.effects, err)
	}
}

// An undo interrupted at any point finishes on the next run.
func TestCorePostgresRecoveryRunsAgainAfterAnInterruption(t *testing.T) {
	shortPostgresWaits(t)
	for _, fail := range []string{"stop", "rebuild", "start", "exec"} {
		t.Run(fail, func(t *testing.T) {
			f, p, j := newPostgresUndoFixture(t, "started", "restoring")
			f.failNext = fail
			if fail == "stop" {
				// Neither the clean nor the forced stop.
				f.failNext = ""
				native := f.capture
				p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
					if args[0] == "stop" {
						return nil, fmt.Errorf("fixture: stop failed")
					}
					return native(ctx, program, args...)
				}
			}
			if fail == "exec" {
				f.failNext, f.ready = "", false
			}
			if _, err := p.RecoverPostgres(context.Background(), j); err == nil {
				t.Fatal("an interrupted undo passed")
			}
			p.Capture, f.ready = f.capture, true
			if _, err := p.RecoverPostgres(context.Background(), j); err != nil {
				t.Fatal(err)
			}
			version, _ := os.ReadFile(filepath.Join(f.data, "postgres", "data", "PG_VERSION"))
			record, _, _ := readCorePostgresMove(f.data, "update-1")
			if strings.TrimSpace(string(version)) != "17" || f.base != oldPostgresFingerprint || f.status != "Running" || record.State != "rolled-back" {
				t.Fatalf("after the second run: %s %s %s %s", version, f.base, f.status, record.State)
			}
		})
	}
}

func TestCorePostgresRecoveryWithoutAChangeDoesNothing(t *testing.T) {
	for _, tc := range []struct{ name, state, stage string }{
		{"no record", "", ""},
		{"kept before anything", "kept", "checking"},
		{"interrupted before anything", "started", "dumping"},
		{"undone by the Control Panel", "kept", "done"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, p, j := newPostgresUndoFixture(t, "kept", "done")
			switch tc.name {
			case "no record":
				if err := os.RemoveAll(corePostgresMoveDir(f.data, "update-1")); err != nil {
					t.Fatal(err)
				}
			case "kept before anything":
				writePostgresMoveFixture(t, f.data, "update-1", map[string]any{"state": "kept", "stage": "checking", "reason": "not enough space"})
			case "interrupted before anything":
				writePostgresMoveFixture(t, f.data, "update-1", map[string]any{"state": "started", "stage": "dumping"})
			case "undone by the Control Panel":
				if err := os.RemoveAll(filepath.Join(f.data, "postgres", "data")); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(filepath.Join(f.data, "postgres", "data-17"), filepath.Join(f.data, "postgres", "data")); err != nil {
					t.Fatal(err)
				}
				f.base = oldPostgresFingerprint
				delete(f.devices, "youeye-pg-move")
			}
			if _, err := p.RecoverPostgres(context.Background(), j); err != nil {
				t.Fatal(err)
			}
			if len(f.effects) != 0 {
				t.Fatal("effects", f.effects)
			}
			if record, _, err := readCorePostgresMove(f.data, "update-1"); err == nil && record.State == "started" {
				t.Fatal("a started record was left open")
			}
			if _, err := os.Stat(corePostgresPausePath(f.data)); !os.IsNotExist(err) {
				t.Fatal("pause left", err)
			}
		})
	}
}
