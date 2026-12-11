package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Package tests check writer closure once and quietly; the tests below cover the wait and the journal lines.
func init() {
	coreWriterSettleWait = 0
	coreCheckpointNotice = func(slog.Level, string) {}
}

type coreWriterSession struct{ kind, application, role, database, state, address string }

// coreWriterFixture answers the writer check's two questions from a list of sessions the way PostgreSQL would:
// a session counts unless the query leaves out its kind. rows(call) gives the sessions at each count question.
type coreWriterFixture struct {
	mu      sync.Mutex
	counts  int
	details int
	rows    func(call int) ([]coreWriterSession, error)
	notices []string
}

func (f *coreWriterFixture) checkpoint(t *testing.T) NativeCoreCheckpoint {
	t.Helper()
	old := coreCheckpointNotice
	coreCheckpointNotice = func(level slog.Level, line string) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.notices = append(f.notices, level.String()+" "+line)
	}
	t.Cleanup(func() { coreCheckpointNotice = old })
	return NativeCoreCheckpoint{Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		if program != "incus" || len(args) < 5 || args[0] != "exec" || args[1] != "youeye-postgres" || !strings.Contains(strings.Join(args, " "), "--dbname=postgres") {
			t.Fatalf("not the scoped writer observation: %s %v", program, args)
		}
		query := args[len(args)-1]
		if !strings.Contains(query, "FROM pg_stat_activity WHERE datname IN ('youeye','youeye_ui','pointer','youeye_id') AND pid <> pg_backend_pid()") {
			t.Fatalf("writer question leaves the platform databases: %s", query)
		}
		if strings.Contains(query, "client_addr") || strings.Contains(query, "client_hostname") || strings.Contains(query, " query") {
			t.Fatal("writer question reads addresses or SQL")
		}
		f.mu.Lock()
		call := f.counts
		if strings.HasPrefix(query, "SELECT count(*) ") {
			f.counts++
		} else {
			f.details++
			call = f.counts - 1
		}
		f.mu.Unlock()
		sessions, err := f.rows(call)
		if err != nil {
			return nil, err
		}
		kept := []coreWriterSession{}
		for _, s := range sessions {
			if s.kind == "autovacuum worker" && strings.Contains(query, "backend_type IS DISTINCT FROM 'autovacuum worker'") {
				continue
			}
			kept = append(kept, s)
		}
		if strings.HasPrefix(query, "SELECT count(*) ") {
			return []byte(strconv.Itoa(len(kept)) + "\n"), nil
		}
		if !strings.Contains(query, "json_build_array(backend_type, application_name, usename, datname, state)") {
			t.Fatalf("unexpected writer detail question: %s", query)
		}
		out := [][]any{}
		for _, s := range kept {
			out = append(out, []any{s.kind, s.application, s.role, s.database, s.state})
		}
		return json.Marshal(out)
	}}
}

func (f *coreWriterFixture) noticeText() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.notices, "\n")
}

func setCoreWriterWait(t *testing.T, wait, poll time.Duration) {
	t.Helper()
	oldWait, oldPoll := coreWriterSettleWait, coreWriterSettlePoll
	coreWriterSettleWait, coreWriterSettlePoll = wait, poll
	t.Cleanup(func() { coreWriterSettleWait, coreWriterSettlePoll = oldWait, oldPoll })
}

func TestCoreWriterCheckPassesAutovacuumAtOnce(t *testing.T) {
	setCoreWriterWait(t, time.Minute, time.Second)
	f := &coreWriterFixture{rows: func(int) ([]coreWriterSession, error) {
		return []coreWriterSession{{kind: "autovacuum worker", database: "youeye_ui"}, {kind: "autovacuum worker", database: "pointer"}}, nil
	}}
	p := f.checkpoint(t)
	if err := p.requireClosedDatabaseWriters(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.counts != 1 || f.details != 0 || f.noticeText() != "" {
		t.Fatalf("autovacuum was waited for: counts=%d details=%d notices=%q", f.counts, f.details, f.noticeText())
	}
}

func TestCoreWriterCheckWaitsForClientsToLeave(t *testing.T) {
	setCoreWriterWait(t, time.Minute, 5*time.Millisecond)
	f := &coreWriterFixture{rows: func(call int) ([]coreWriterSession, error) {
		if call < 3 {
			return []coreWriterSession{{kind: "client backend", application: "youeye-platform", role: "youeye", database: "youeye", state: "idle"}}, nil
		}
		return nil, nil
	}}
	p := f.checkpoint(t)
	if err := p.requireClosedDatabaseWriters(context.Background()); err != nil {
		t.Fatal(err)
	}
	notices := f.noticeText()
	if f.counts != 4 || f.details != 0 || !strings.Contains(notices, "INFO waiting for 1 platform database session(s) to end") || !strings.Contains(notices, "INFO platform database sessions ended after") {
		t.Fatalf("counts=%d details=%d notices=%q", f.counts, f.details, notices)
	}
}

func TestCoreWriterCheckRefusesAClientThatStaysAndNamesIt(t *testing.T) {
	setCoreWriterWait(t, 200*time.Millisecond, 5*time.Millisecond)
	for _, kind := range []string{"client backend", "background worker", "walsender"} {
		f := &coreWriterFixture{rows: func(int) ([]coreWriterSession, error) {
			return []coreWriterSession{
				{kind: kind, application: "youeye platform\nx", role: "youeye", database: "youeye", state: "idle", address: "10.0.0.9"},
				{kind: "autovacuum worker", database: "youeye"},
			}, nil
		}}
		p := f.checkpoint(t)
		start := time.Now()
		err := p.requireClosedDatabaseWriters(context.Background())
		if !errors.Is(err, errCoreWritersOpen) || err.Error() != "platform database writers are not closed" {
			t.Fatalf("%s: a live writer was let through: %v", kind, err)
		}
		if time.Since(start) < 200*time.Millisecond || f.counts < 2 || f.details != 1 {
			t.Fatalf("%s: did not wait before refusing: counts=%d details=%d", kind, f.counts, f.details)
		}
		notices := f.noticeText()
		// The line that says why the step failed is a warning: a support report keeps a week of warnings.
		want := "WARN 1 platform database session(s) still open after"
		named := "1x " + strings.ReplaceAll(kind, " ", "_") + " youeye_platform_x youeye youeye idle"
		if !strings.Contains(notices, want) || !strings.Contains(notices, named) || strings.Contains(notices, "10.0.0.9") || strings.Contains(notices, "autovacuum") {
			t.Fatalf("%s: journal line does not name what is left: %q", kind, notices)
		}
	}
}

func TestCoreWriterCheckAsksAgainWhenUnanswered(t *testing.T) {
	setCoreWriterWait(t, time.Minute, 5*time.Millisecond)
	f := &coreWriterFixture{rows: func(call int) ([]coreWriterSession, error) {
		if call < 2 {
			return nil, errors.New("the database system is starting up")
		}
		return nil, nil
	}}
	p := f.checkpoint(t)
	if err := p.requireClosedDatabaseWriters(context.Background()); err != nil || f.counts != 3 {
		t.Fatalf("err=%v counts=%d", err, f.counts)
	}
	if notices := f.noticeText(); !strings.Contains(notices, "INFO platform database sessions could not be read yet; waiting") {
		t.Fatalf("notices=%q", notices)
	}

	// Never answered, or answered with anything but a count: never taken for closed.
	setCoreWriterWait(t, 30*time.Millisecond, 5*time.Millisecond)
	for _, answer := range []string{"", "x", "-1", "0 1"} {
		p := NativeCoreCheckpoint{Capture: func(context.Context, string, ...string) ([]byte, error) { return []byte(answer), nil }}
		if err := p.requireClosedDatabaseWriters(context.Background()); !errors.Is(err, errCoreWritersOpen) {
			t.Fatalf("answer %q passed: %v", answer, err)
		}
	}
	f = &coreWriterFixture{rows: func(int) ([]coreWriterSession, error) { return nil, errors.New("incus exec failed") }}
	p = f.checkpoint(t)
	if err := p.requireClosedDatabaseWriters(context.Background()); !errors.Is(err, errCoreWritersOpen) || f.details != 0 {
		t.Fatalf("an unreadable observation passed: %v (details %d)", err, f.details)
	}
	if notices := f.noticeText(); !strings.Contains(notices, "WARN platform database sessions could not be read after") {
		t.Fatalf("notices=%q", notices)
	}
}

func TestCoreWriterCheckEndsWithItsContext(t *testing.T) {
	setCoreWriterWait(t, time.Minute, 5*time.Millisecond)
	f := &coreWriterFixture{rows: func(int) ([]coreWriterSession, error) {
		return []coreWriterSession{{kind: "client backend", application: "postgres.js", role: "youeye", database: "youeye_ui", state: "idle"}}, nil
	}}
	p := f.checkpoint(t)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	start := time.Now()
	if err := p.requireClosedDatabaseWriters(ctx); !errors.Is(err, errCoreWritersOpen) {
		t.Fatal("a live writer was let through", err)
	}
	if time.Since(start) > 5*time.Second || f.details != 0 {
		t.Fatalf("the wait outlived its context (%s, details %d)", time.Since(start), f.details)
	}
	if notices := f.noticeText(); !strings.Contains(notices, "1 platform database session(s) still open after") || !strings.Contains(notices, "(the wait was cancelled)") {
		t.Fatalf("notices=%q", notices)
	}
}

func TestCoreWriterCheckNamesTheMostFrequentFirst(t *testing.T) {
	setCoreWriterWait(t, 0, time.Millisecond)
	f := &coreWriterFixture{rows: func(int) ([]coreWriterSession, error) {
		rows := []coreWriterSession{{kind: "client backend", application: "a-rare", role: "youeye", database: "youeye", state: "idle"}}
		for i := 0; i < 12; i++ {
			rows = append(rows, coreWriterSession{kind: "client backend", application: "app" + strconv.Itoa(i%11), role: "youeye", database: "pointer", state: "idle"})
		}
		return rows, nil
	}}
	p := f.checkpoint(t)
	if err := p.requireClosedDatabaseWriters(context.Background()); !errors.Is(err, errCoreWritersOpen) {
		t.Fatal(err)
	}
	notices := f.noticeText()
	if !strings.Contains(notices, "13 platform database session(s) still open after 0s: 2x client_backend app0 youeye pointer idle; 1x ") || !strings.HasSuffix(notices, "; … (kind application role database state)") {
		t.Fatalf("notices=%q", notices)
	}
}

// Every caller shares the wait: the checkpoint's preflight, the recovery fence and the abort.
func TestCoreWriterCheckWaitIsSharedByInspect(t *testing.T) {
	setCoreWriterWait(t, time.Minute, 5*time.Millisecond)
	calls := 0
	p := NativeCoreCheckpoint{Capture: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		query := args[len(args)-1]
		switch {
		case strings.Contains(query, "pg_stat_activity"):
			calls++
			if calls < 3 {
				return []byte("1"), nil
			}
			return []byte("0"), nil
		case strings.Contains(query, "pg_database_size"):
			return []byte(`[{"name":"youeye","owner":"youeye","size_bytes":1024},{"name":"youeye_ui","owner":"youeye","size_bytes":2048}]`), nil
		case strings.Contains(query, "FROM pg_tables"):
			return []byte(`[]`), nil
		default:
			return []byte("authority"), nil
		}
	}}
	if _, err := p.InspectDatabases(context.Background()); err != nil || calls != 3 {
		t.Fatalf("err=%v calls=%d", err, calls)
	}
}
