package systemupdate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// The System update's move-postgres step and its undo, recovery-postgres.
//
// The target release's Control Panel moves the system database to the newest
// PostgreSQL major it pins (control-panel/src/lib/infrastructure/
// postgres-system-move.ts): Spine starts it once with POST
// /api/appliance/core-postgres and follows it with GET until the Control
// Panel's durable record (Data/postgres/upgrade/<sha256(request)>/move.json)
// ends. "moved" and "kept" (the move was not due, or failed and was undone by
// the Control Panel: the box keeps its major and the update goes on) pass the
// step; "failed", or a record left "started" by a Control Panel that no longer
// runs it, fails the step, and the update's recovery runs recovery-postgres
// before recovery-paired-restore: the checkpoint's archives belong to the old
// cluster (its pg_authid fingerprint), so its files and image come back first.

const (
	corePostgresContainer = "youeye-postgres"
	corePostgresMoveMount = "youeye-pg-move"
	// corePostgresAnswerWait: the Control Panel may be unreachable for a while
	// (it restarted); past this the move's outcome is unknown and the step fails.
	corePostgresAnswerWait = 10 * time.Minute
)

// errCorePostgresNoMover: the target Control Panel has no core-postgres
// endpoint (a release older than the move). It moves nothing, so the files and
// the image stay as they are and the update goes on.
var errCorePostgresNoMover = errors.New("the new Control Panel does not move PostgreSQL")

// corePostgresMovePoll is how often the step reads the move, and
// corePostgresReadyWait how long the undo waits for the old engine; tests
// shorten both.
var (
	corePostgresMovePoll  = 2 * time.Second
	corePostgresReadyWait = 2 * time.Minute
	// corePostgresMoveWait bounds one move. It ends inside the action child's own limit (RuntimeMaxSec=2h in
	// CoreSystemdRunner.Start), so a move that runs too long fails with a reason instead of a killed child. The
	// Control Panel keeps a database it cannot move in time and undoes its own move at 100 minutes
	// (postgres-system-move.ts), so this wait ends only when the Control Panel itself is stuck.
	corePostgresMoveWait = 110 * time.Minute
)

// CorePostgresMoveRecord is the part of the Control Panel's move record that
// Spine reads (and, for the undo, writes back with state "rolled-back").
type CorePostgresMoveRecord struct {
	Schema    string `json:"schema"`
	RequestID string `json:"request_id"`
	State     string `json:"state"`
	Stage     string `json:"stage"`
	From      *struct {
		Major       int    `json:"major"`
		Version     string `json:"version"`
		Image       string `json:"image"`
		Fingerprint string `json:"fingerprint"`
	} `json:"from,omitempty"`
	Instance *struct {
		Config  map[string]string            `json:"config"`
		Devices map[string]map[string]string `json:"devices"`
	} `json:"instance,omitempty"`
	Evidence string `json:"evidence,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

type corePostgresMoveReceipt struct {
	Managed   bool   `json:"managed"`
	RequestID string `json:"request_id"`
	State     string `json:"state"`
	Stage     string `json:"stage"`
	Running   bool   `json:"running"`
}

func corePostgresRoot(dataRoot string) string { return filepath.Join(dataRoot, "postgres") }

func corePostgresMoveDir(dataRoot, request string) string {
	return filepath.Join(corePostgresRoot(dataRoot), "upgrade", fmt.Sprintf("%x", sha256.Sum256([]byte(request))))
}

// corePostgresPausePath is the Control Panel's "the database is moving" file.
func corePostgresPausePath(dataRoot string) string {
	return filepath.Join(corePostgresRoot(dataRoot), "upgrade", "moving")
}

// readCorePostgresMove reads this request's move record; os.ErrNotExist when
// the Control Panel never began one.
func readCorePostgresMove(dataRoot, request string) (CorePostgresMoveRecord, []byte, error) {
	var record CorePostgresMoveRecord
	raw, err := ReadCoreState(filepath.Join(corePostgresMoveDir(dataRoot, request), "move.json"), 1<<20)
	if err != nil {
		return record, nil, err
	}
	if json.Unmarshal(raw, &record) != nil || record.Schema != "youeye.postgres-move.v1" || record.RequestID != request {
		return record, nil, fmt.Errorf("PostgreSQL move record differs from this request")
	}
	switch record.State {
	case "started", "moved", "kept", "failed", "rolled-back":
	default:
		return record, nil, fmt.Errorf("PostgreSQL move record has an unknown state")
	}
	return record, raw, nil
}

// corePostgresMoveObservation maps the durable record to the step's outcome.
// running is the Control Panel's word that its process still runs the move.
func corePostgresMoveObservation(record CorePostgresMoveRecord, running bool) CoreActionObservation {
	evidence := strings.TrimSpace(record.Evidence)
	switch record.State {
	case "moved", "kept":
		if evidence == "" {
			evidence = "PostgreSQL move " + record.State
		}
		return CoreActionObservation{State: "succeeded", Evidence: evidence}
	case "failed":
		if evidence == "" {
			evidence = "PostgreSQL move failed: " + record.Reason
		}
		return CoreActionObservation{State: "failed", Evidence: evidence}
	case "started":
		if running {
			return CoreActionObservation{State: "running", Evidence: "moving PostgreSQL: " + record.Stage}
		}
		return CoreActionObservation{State: "failed", Evidence: "the PostgreSQL move was interrupted at " + record.Stage + "; the update's recovery puts the previous PostgreSQL back"}
	}
	return CoreActionObservation{State: "failed", Evidence: "the PostgreSQL move ended as " + record.State}
}

// MovePostgres runs (begin) or observes the move-postgres step. It never
// sends the POST a second time: a record or a started receipt is followed.
func (s NativeCoreServices) MovePostgres(ctx context.Context, j CoreJournal, begin bool) (CoreActionObservation, error) {
	if !j.PostgresMove {
		return CoreActionObservation{}, fmt.Errorf("this core request has no PostgreSQL move")
	}
	active := false
	for _, step := range j.Steps {
		if step.Name == "move-postgres" && step.State == "started" {
			active = true
		}
	}
	if j.Phase != "applying" || !active {
		return CoreActionObservation{}, fmt.Errorf("exact active PostgreSQL move action required")
	}
	ask := s.PostgresMoveAPI
	if ask == nil {
		ask = s.corePostgresMoveHTTP
	}
	// The record first: an answer the Control Panel lost is never a reason to
	// start again.
	_, _, err := readCorePostgresMove(s.Checkpoint.DataRoot, j.RequestID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return CoreActionObservation{State: "unknown"}, err
	}
	if errors.Is(err, os.ErrNotExist) {
		if !begin {
			if _, err := ask(ctx, j, false); errors.Is(err, errCorePostgresNoMover) {
				return CoreActionObservation{State: "succeeded", Evidence: "kept PostgreSQL: the new Control Panel does not move it"}, nil
			}
			return CoreActionObservation{State: "unknown", Evidence: "no PostgreSQL move record"}, nil
		}
		if _, err := ask(ctx, j, true); errors.Is(err, errCorePostgresNoMover) {
			return CoreActionObservation{State: "succeeded", Evidence: "kept PostgreSQL: the new Control Panel does not move it"}, nil
		} else if err != nil {
			return CoreActionObservation{State: "unknown"}, err
		}
	}
	if !begin {
		receipt, err := ask(ctx, j, false)
		if err != nil {
			return CoreActionObservation{State: "unknown"}, err
		}
		return s.corePostgresMoveResult(j, receipt)
	}
	parent := ctx
	ctx, cancel := context.WithTimeout(ctx, corePostgresMoveWait)
	defer cancel()
	lastAnswer := time.Now()
	for {
		receipt, err := ask(ctx, j, false)
		if err == nil {
			lastAnswer = time.Now()
			observation, err := s.corePostgresMoveResult(j, receipt)
			if err != nil || observation.State != "running" {
				return observation, err
			}
		} else if time.Since(lastAnswer) > corePostgresAnswerWait {
			return CoreActionObservation{State: "failed", Evidence: "the Control Panel stopped answering during the PostgreSQL move; the update's recovery puts the previous PostgreSQL back"}, nil
		}
		timer := time.NewTimer(corePostgresMovePoll)
		select {
		case <-ctx.Done():
			timer.Stop()
			if parent.Err() != nil {
				return CoreActionObservation{State: "unknown"}, parent.Err()
			}
			return CoreActionObservation{State: "failed", Evidence: fmt.Sprintf("the PostgreSQL move did not end within %d minutes; the update's recovery puts the previous PostgreSQL back", int(corePostgresMoveWait/time.Minute))}, nil
		case <-timer.C:
		}
	}
}

// corePostgresMoveResult binds the Control Panel's answer to its durable
// record: a terminal state counts only when the record on Data says it too.
func (s NativeCoreServices) corePostgresMoveResult(j CoreJournal, receipt corePostgresMoveReceipt) (CoreActionObservation, error) {
	if !receipt.Managed || receipt.RequestID != j.RequestID {
		return CoreActionObservation{State: "unknown"}, fmt.Errorf("PostgreSQL move answer differs from this request")
	}
	record, _, err := readCorePostgresMove(s.Checkpoint.DataRoot, j.RequestID)
	if err != nil {
		return CoreActionObservation{State: "unknown"}, err
	}
	if receipt.State != record.State {
		// The record moved on between the two reads: read again next time.
		return CoreActionObservation{State: "running", Evidence: "moving PostgreSQL: " + record.Stage}, nil
	}
	return corePostgresMoveObservation(record, receipt.Running), nil
}

func (s NativeCoreServices) corePostgresMoveHTTP(ctx context.Context, j CoreJournal, begin bool) (corePostgresMoveReceipt, error) {
	var receipt corePostgresMoveReceipt
	record, err := s.Checkpoint.Read(j)
	if err != nil {
		return receipt, err
	}
	ip, err := s.componentAddress(ctx, "youeye-control", record.Inventory.Bridge)
	if err != nil {
		return receipt, err
	}
	port := 3000
	if s.CPPort != 0 {
		port = s.CPPort
	}
	rawToken, err := ReadCoreState(filepath.Join(s.Checkpoint.DataRoot, "config", "cli-token"), 128)
	if err != nil {
		return receipt, fmt.Errorf("current native component credential unavailable")
	}
	token := strings.TrimSpace(string(rawToken))
	if !validSHA256(token) {
		return receipt, fmt.Errorf("invalid current native component credential")
	}
	transport := &http.Transport{Proxy: nil, DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	endpoint := fmt.Sprintf("http://%s:%d/api/appliance/core-postgres", ip, port)
	method, body := http.MethodGet, io.Reader(nil)
	if begin {
		raw, _ := json.Marshal(map[string]string{"request_id": j.RequestID})
		method, body = http.MethodPost, bytes.NewReader(raw)
	} else {
		endpoint += "?request=" + j.RequestID
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return receipt, err
	}
	req.Header.Set("X-CLI-Token", token)
	if begin {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return receipt, fmt.Errorf("the Control Panel did not answer about the PostgreSQL move")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 16385))
	if err != nil || len(raw) > 16384 {
		return receipt, fmt.Errorf("oversized PostgreSQL move answer")
	}
	if resp.StatusCode == http.StatusNotFound {
		return receipt, errCorePostgresNoMover
	}
	if resp.StatusCode != http.StatusOK {
		var refusal struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(raw, &refusal)
		return receipt, fmt.Errorf("the Control Panel refused the PostgreSQL move (%d): %s", resp.StatusCode, coreFirstLine(refusal.Error))
	}
	if json.Unmarshal(raw, &receipt) != nil {
		return receipt, fmt.Errorf("unreadable PostgreSQL move answer")
	}
	return receipt, nil
}

func coreFirstLine(text string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	if len(line) > 200 {
		line = line[:200]
	}
	return line
}

// corePostgresInstance is the part of youeye-postgres the undo reads and puts back.
type corePostgresInstance struct {
	Architecture string                       `json:"architecture"`
	Config       map[string]string            `json:"config"`
	Devices      map[string]map[string]string `json:"devices"`
	Ephemeral    bool                         `json:"ephemeral"`
	Profiles     []string                     `json:"profiles"`
	Stateful     bool                         `json:"stateful"`
	Description  string                       `json:"description"`
	Status       string                       `json:"status"`
}

// RecoverPostgres is recovery-postgres: when this request's move changed
// anything (the old files renamed, another image, the move's mount), it stops
// youeye-postgres, deletes the new files, renames data-<old> back, rebuilds
// on the recorded old image (local fingerprint, no network), puts the recorded
// config and devices back, starts it and checks the old major. Each part looks
// first, so the step can run again after an interruption.
func (p NativeCoreCheckpoint) RecoverPostgres(ctx context.Context, j CoreJournal) (string, error) {
	pause := corePostgresPausePath(p.DataRoot)
	record, _, err := readCorePostgresMove(p.DataRoot, j.RequestID)
	if errors.Is(err, os.ErrNotExist) {
		_ = os.Remove(pause)
		return "no PostgreSQL move was recorded for this request", nil
	}
	if err != nil {
		return "", err
	}
	if record.From == nil || record.Instance == nil || record.From.Major < 10 || record.From.Major > 99 || !validSHA256(record.From.Fingerprint) {
		// Stopped before anything changed. A record left started would hold
		// every later rebuild of youeye-postgres: it is closed.
		if record.State == "started" {
			if err := p.markPostgresRolledBack(j.RequestID); err != nil {
				return "", err
			}
		}
		_ = os.Remove(pause)
		return "the PostgreSQL move changed nothing (it stopped at " + record.Stage + ")", nil
	}
	root := corePostgresRoot(p.DataRoot)
	data := filepath.Join(root, "data")
	old := filepath.Join(root, fmt.Sprintf("data-%d", record.From.Major))
	instance, err := p.corePostgresInstance(ctx)
	if err != nil {
		return "", err
	}
	_, oldErr := os.Lstat(old)
	renamed := oldErr == nil
	if oldErr != nil && !errors.Is(oldErr, os.ErrNotExist) {
		return "", oldErr
	}
	_, mounted := instance.Devices[corePostgresMoveMount]
	rebuilt := instance.Config["volatile.base_image"] != record.From.Fingerprint
	changed := renamed || rebuilt || mounted
	settled := record.State == "kept" || record.State == "rolled-back"
	if !changed && settled && instance.Status == "Running" {
		_ = os.Remove(pause)
		return fmt.Sprintf("PostgreSQL %d's files and image were unchanged (%s)", record.From.Major, record.State), nil
	}
	if changed {
		if err := p.putPostgresBack(ctx, record, instance, data, old, renamed, rebuilt); err != nil {
			return "", err
		}
		if instance, err = p.corePostgresInstance(ctx); err != nil {
			return "", err
		}
	}
	// An undo interrupted after its rebuild, or a Control Panel undo that
	// failed at the start, leaves the old PostgreSQL stopped.
	if instance.Status != "Running" {
		if _, err := p.capture(ctx, "incus", "start", corePostgresContainer); err != nil {
			return "", fmt.Errorf("youeye-postgres did not start after the undo")
		}
	}
	version, err := os.ReadFile(filepath.Join(data, "PG_VERSION"))
	if err != nil || strings.TrimSpace(string(version)) != strconv.Itoa(record.From.Major) {
		return "", fmt.Errorf("the PostgreSQL files are not PostgreSQL %d after the undo", record.From.Major)
	}
	if err := p.waitPostgresReady(ctx); err != nil {
		return "", err
	}
	if changed || !settled {
		if err := p.markPostgresRolledBack(j.RequestID); err != nil {
			return "", err
		}
	}
	_ = os.Remove(pause)
	return fmt.Sprintf("PostgreSQL %s and its files put back (the move was at %s)", record.From.Version, record.Stage), nil
}

// putPostgresBack stops youeye-postgres, puts data-<old> back as data,
// rebuilds on the old image and puts its recorded config and devices back. It
// leaves the container stopped.
func (p NativeCoreCheckpoint) putPostgresBack(ctx context.Context, record CorePostgresMoveRecord, instance corePostgresInstance, data, old string, renamed, rebuilt bool) error {
	if instance.Status == "Running" {
		if _, err := p.capture(ctx, "incus", "stop", corePostgresContainer, "--timeout=90"); err != nil {
			if _, err := p.capture(ctx, "incus", "stop", corePostgresContainer, "--force"); err != nil {
				return fmt.Errorf("youeye-postgres did not stop for the undo")
			}
		}
	}
	if renamed {
		if err := os.RemoveAll(data); err != nil {
			return err
		}
		if err := os.Rename(old, data); err != nil {
			return err
		}
	}
	if rebuilt {
		if _, err := p.capture(ctx, "incus", "rebuild", record.From.Fingerprint, corePostgresContainer, "--force"); err != nil {
			return fmt.Errorf("youeye-postgres could not be rebuilt on its previous image")
		}
	}
	instance, err := p.corePostgresInstance(ctx)
	if err != nil {
		return err
	}
	config := map[string]string{}
	for key, value := range record.Instance.Config {
		if !strings.HasPrefix(key, "volatile.") {
			config[key] = value
		}
	}
	for key, value := range instance.Config {
		if strings.HasPrefix(key, "volatile.") {
			config[key] = value
		}
	}
	devices := map[string]map[string]string{}
	for name, device := range record.Instance.Devices {
		if name != corePostgresMoveMount {
			devices[name] = device
		}
	}
	raw, err := json.Marshal(struct {
		Architecture string                       `json:"architecture"`
		Config       map[string]string            `json:"config"`
		Devices      map[string]map[string]string `json:"devices"`
		Ephemeral    bool                         `json:"ephemeral"`
		Profiles     []string                     `json:"profiles"`
		Stateful     bool                         `json:"stateful"`
		Description  string                       `json:"description"`
	}{instance.Architecture, config, devices, instance.Ephemeral, instance.Profiles, instance.Stateful, instance.Description})
	if err != nil {
		return err
	}
	if err := p.stdin(ctx, bytes.NewReader(raw), "incus", "config", "edit", corePostgresContainer); err != nil {
		return fmt.Errorf("youeye-postgres's previous configuration could not be put back")
	}
	return nil
}

// postgresMoveMayHaveStopped: this request's graph has the move and its record got past the checks (from is set),
// so the move may have stopped youeye-postgres. An unreadable record counts too: recovery-postgres judges it.
func (p NativeCoreCheckpoint) postgresMoveMayHaveStopped(j CoreJournal) bool {
	if !j.PostgresMove {
		return false
	}
	record, _, err := readCorePostgresMove(p.DataRoot, j.RequestID)
	if errors.Is(err, os.ErrNotExist) {
		return false
	}
	return err != nil || record.From != nil
}

// corePostgresStopped: youeye-postgres is not running (stopped by a move, or never started again after it).
func (p NativeCoreCheckpoint) corePostgresStopped(ctx context.Context) (bool, error) {
	instance, err := p.corePostgresInstance(ctx)
	if err != nil {
		return false, err
	}
	return instance.Status != "Running", nil
}

func (p NativeCoreCheckpoint) corePostgresInstance(ctx context.Context) (corePostgresInstance, error) {
	var instance corePostgresInstance
	raw, err := p.capture(ctx, "incus", "query", "/1.0/instances/"+corePostgresContainer)
	if err != nil {
		return instance, err
	}
	if json.Unmarshal(raw, &instance) != nil || instance.Config == nil {
		return instance, fmt.Errorf("youeye-postgres could not be read")
	}
	return instance, nil
}

// waitPostgresReady: the old engine accepts connections again (up to two minutes).
func (p NativeCoreCheckpoint) waitPostgresReady(ctx context.Context) error {
	deadline := time.Now().Add(corePostgresReadyWait)
	for {
		if _, err := p.capture(ctx, "incus", "exec", corePostgresContainer, "--mode=non-interactive", "--", "pg_isready", "-q", "-U", "youeye"); err == nil {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("PostgreSQL did not accept connections after the undo")
		}
		timer := time.NewTimer(corePostgresMovePoll)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (p NativeCoreCheckpoint) markPostgresRolledBack(request string) error {
	path := filepath.Join(corePostgresMoveDir(p.DataRoot, request), "move.json")
	_, raw, err := readCorePostgresMove(p.DataRoot, request)
	if err != nil {
		return err
	}
	var record map[string]any
	if err := json.Unmarshal(raw, &record); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	record["state"], record["stage"], record["updated_at"], record["finished_at"] = "rolled-back", "done", now, now
	record["reason"] = "the System update was rolled back"
	out, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	return atomicWrite(path, append(out, '\n'), 0600)
}

// stdin runs a native command with input (RestoreStream in tests).
func (p NativeCoreCheckpoint) stdin(ctx context.Context, input io.Reader, program string, args ...string) error {
	if p.RestoreStream != nil {
		return p.RestoreStream(ctx, input, program, args...)
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if program == "incus" {
		args = append([]string{"--force-local", "--project", "default"}, args...)
	}
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = input, io.Discard, io.Discard
	return cmd.Run()
}

// PlatformDatabasePaused says whether the Control Panel's "the database is
// moving" file names a move that is still started: the platform database's
// users wait then (control-panel lib/postgres/platform.ts reads the same). No
// file, or a file naming no request, is no pause.
func PlatformDatabasePaused(dataRoot string) (bool, error) {
	raw, err := ReadCoreState(corePostgresPausePath(dataRoot), 4096)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	request := strings.TrimSpace(string(raw))
	if request == "" {
		return false, nil
	}
	record, _, err := readCorePostgresMove(dataRoot, request)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return record.State == "started", nil
}
