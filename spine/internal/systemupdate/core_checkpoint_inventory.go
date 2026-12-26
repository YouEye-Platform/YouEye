package systemupdate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

type CoreCheckpointContainer struct {
	Name      string  `json:"name"`
	RootPool  string  `json:"root_pool,omitempty"`
	UUID      string  `json:"uuid"`
	Running   bool    `json:"running"`
	Autostart *string `json:"autostart,omitempty"`
	Snapshot  string  `json:"snapshot,omitempty"`
	// Kept: the checkpoint leaves this container alone (no hold, no stop, no start). Set once by Inspect and frozen
	// in the record, only for an update with no host part, and only for a container that writes nothing the
	// checkpoint captures or restores: Caddy, Pi-hole and the containers of an app with no database in the shared
	// PostgreSQL (coreCheckpointKeepable). Absent (records of earlier Spines, and every host update) means fenced,
	// as it always was; every later Spine must keep reading it that way.
	Kept bool `json:"kept,omitempty"`
}

type CoreCheckpointFiles struct {
	Path       string `json:"path"` // exact relative platform path, never an arbitrary restore destination
	Present    bool   `json:"present"`
	Dataset    string `json:"dataset,omitempty"`
	Mountpoint string `json:"mountpoint,omitempty"`
	Snapshot   string `json:"snapshot,omitempty"`
}

type CoreCheckpointInventory struct {
	Bridge             string                    `json:"bridge"`
	IngressPorts       []uint16                  `json:"ingress_ports"`
	Schema             string                    `json:"schema"`
	RequestID          string                    `json:"request_id"`
	ManifestSHA256     string                    `json:"manifest_sha256"`
	Machine            CoreMachineIdentity       `json:"machine"`
	Containers         []CoreCheckpointContainer `json:"containers"`
	Files              []CoreCheckpointFiles     `json:"files"`
	AppInventorySHA256 string                    `json:"app_inventory_sha256"`
}

// NativeCoreCheckpoint owns only this appliance's frozen platform resources.
// Commands capture bounded data privately; errors never include provider output,
// SQL, container environments or owner values.
type NativeCoreCheckpoint struct {
	DNSHostAddress func(context.Context) (string, error)
	// StartKeptDNS starts Pi-hole the way Spine's host-IP check does, for a health step after a restart of the box
	// (startKeptDNS). Nil: the health step leaves it to that check.
	StartKeptDNS func(context.Context) error
	// Set only while the exact original recovery child is locked and settled.
	allowDNSRepairStart bool
	// forceStop: the recovery fence's last try stops by force a writer that does not stop by itself (stopWriter).
	forceStop bool
	// leaveWritersOpen: on the same last try, closeCheckpointWriters holds and stops every other container after one
	// that did not stop, and a fence of a checkpoint that never activated then passes with that one left as it is
	// (Fence, coreFenceLeftOpenEvidence), so that the box opens again on its installed release.
	leaveWritersOpen bool
	// fenceUnapplied: the recovery fence of a checkpoint that never activated (coreCheckpointUnapplied), on every
	// try. An app container that an earlier try left neither running nor stopped (Error, Frozen) is then one more
	// writer to stop, not a changed box: it is stopped again, and the last try may leave it open as above.
	fenceUnapplied       bool
	recoveryPreviousBoot string
	recoveryCurrentBoot  string
	AvailableDataBytes   func(string) (uint64, error)
	RestoreStream        func(context.Context, io.Reader, string, ...string) error
	Stream               func(context.Context, io.Writer, string, ...string) error
	MachineObservation   func() (CoreMachineIdentity, error)
	Bridge               string
	IngressPorts         []uint16
	Root                 string
	DataRoot             string
	StatePath            string
	Capture              func(context.Context, string, ...string) ([]byte, error)
	// Parts gives the core parts their old containers back in a recovery (core_parts.go). Without an API (tests
	// of other parts) nothing is restored.
	Parts corepart.Parts
}

type coreBoundedOutput struct {
	bytes.Buffer
	limit int
}

func (w *coreBoundedOutput) Write(p []byte) (int, error) {
	if w.Len()+len(p) > w.limit {
		return 0, fmt.Errorf("native observation exceeded its bound")
	}
	return w.Buffer.Write(p)
}

func captureCoreNative(ctx context.Context, program string, args ...string) ([]byte, error) {
	return runCoreNative(ctx, 2*time.Minute, false, program, args...)
}

// runCoreNative runs one native command within limit. quiet leaves a failure out of the journal: the caller
// expects it (an app's stop that ends with its container, a state look while Incus stops it) and says what counts.
func runCoreNative(ctx context.Context, limit time.Duration, quiet bool, program string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	asked := args // the journal and the error name the command as its caller wrote it
	if program == "incus" {
		var err error
		args, err = coreNativeIncusArgs(args)
		if err != nil {
			return nil, err
		}
	}
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.WaitDelay = 5 * time.Second // a child that keeps the output open does not outlast the time limit
	out := &coreBoundedOutput{limit: 32 << 20}
	stderr := &coreTailOutput{limit: coreNativeStderrLimit}
	cmd.Stdout, cmd.Stderr = out, stderr
	if err := cmd.Run(); err != nil {
		if quiet {
			return nil, coreNativeCommandFailure(ctx, err, program, asked)
		}
		return nil, coreNativeCommandFailed(ctx, err, program, asked, stderr.String())
	}
	return out.Bytes(), nil
}

// coreNativeStderrLimit bounds what a failed native command leaves in the journal.
const coreNativeStderrLimit = 2 << 10

// errCoreNativeCommand: a native command of the checkpoint, the recovery fence or the release ended with an error
// (its exit status, a time limit, or a program that could not run). The error names the command (program and
// subcommand) and nothing it printed: the text reaches the action's evidence and the status answer
// (coreRunnerEffectEvidence). What Incus or the program said goes to the journal only (coreNativeCommandFailed).
var errCoreNativeCommand = errors.New("native command failed")

type coreNativeCommandError struct {
	Command  string
	ExitCode int // -1: it did not exit by itself (time limit, could not be started)
}

func (e *coreNativeCommandError) Error() string {
	if e.ExitCode < 0 {
		return fmt.Sprintf("native command %q did not finish", e.Command)
	}
	return fmt.Sprintf("native command %q failed (exit status %d)", e.Command, e.ExitCode)
}

func (e *coreNativeCommandError) Unwrap() error { return errCoreNativeCommand }

// coreNativeCommandName is a command's program and subcommand ("incus stop", "incus config set", "nft"): never its
// arguments, which name containers and paths but may also carry SQL or a script.
func coreNativeCommandName(program string, args []string) string {
	name := program
	if program != "incus" {
		return name
	}
	words := 0
	for _, arg := range args {
		if strings.HasPrefix(arg, "-") {
			continue
		}
		name += " " + arg
		words++
		if words == 2 || (arg != "config" && arg != "image" && arg != "network" && arg != "storage" && arg != "snapshot" && arg != "profile") {
			break
		}
	}
	return name
}

// coreNativeCommandFailed writes the failed command with its arguments, exit status and a bounded tail of its error
// output to the journal, and returns the error that names only the command.
func coreNativeCommandFailed(ctx context.Context, err error, program string, args []string, stderr string) error {
	failure := coreNativeCommandFailure(ctx, err, program, args)
	redacted, secrets := coreRedactedArgs(args)
	line := strings.Join(append([]string{program}, redacted...), " ")
	if len(stderr) >= coreNativeStderrLimit {
		// The kept tail may begin inside a value: it starts at its first full line, or (one long line) its first
		// full word.
		cut := strings.TrimRight(stderr, "\n")
		if i := strings.IndexByte(cut, '\n'); i >= 0 {
			stderr = "… " + cut[i+1:]
		} else if i := strings.IndexAny(cut, " \t"); i >= 0 {
			stderr = "… " + cut[i+1:]
		} else {
			stderr = ""
		}
	}
	// What the command printed may repeat a value it was given; the longest first, so a shorter value inside a
	// longer one does not break the longer one's match. A value under 4 characters is not looked for: it would
	// blank ordinary words.
	sort.Slice(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
	for _, secret := range secrets {
		if len(secret) >= 4 {
			stderr = strings.ReplaceAll(stderr, secret, "…")
		}
	}
	if len(line) > 512 {
		line = strings.ToValidUTF8(line[:512], "") + "…"
	}
	cause := strings.Join(strings.Fields(stderr), " ")
	switch {
	case failure.ExitCode >= 0:
		line += fmt.Sprintf(" (exit status %d)", failure.ExitCode)
	case ctx.Err() != nil:
		line += " (time limit reached)"
	default:
		line += " (" + err.Error() + ")"
	}
	if cause != "" {
		line += ": " + cause
	}
	coreCheckpointNotice(slog.LevelWarn, "native command failed: "+line)
	return failure
}

func coreNativeCommandFailure(_ context.Context, err error, program string, args []string) *coreNativeCommandError {
	failure := &coreNativeCommandError{Command: coreNativeCommandName(program, args), ExitCode: -1}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() >= 0 {
		failure.ExitCode = exit.ExitCode()
	}
	return failure
}

// coreSecretWord: an argument naming one of these carries a secret in its value.
var coreSecretWord = regexp.MustCompile(`(?i)pass|secret|token|key|pgoptions|credential`)

// coreRedactedArgs is a failed command's arguments as the journal may keep them, with the values it took out. "…"
// stands for the value of every environment variable given to a command (`--env NAME=value`, `--env=NAME=value`,
// `-e`, `--setenv`, `-E`, before any `--`), of every Incus `environment.` key (`environment.NAME=value`, or
// `config set`/`profile set <name> environment.NAME <value>`), of a key or NAME=value whose name says it is a
// secret, and of nothing else (the box's database passwords travel those ways). SQL given as an argument is kept: it
// names no secret.
func coreRedactedArgs(args []string) (out, secrets []string) {
	out = make([]string, len(args))
	copy(out, args)
	redactValue := func(arg string) string {
		value, name := arg, ""
		if i := strings.Index(arg, "="); i >= 0 {
			value, name = arg[i+1:], arg[:i]
			arg = arg[:i+1]
		} else {
			arg = ""
		}
		if value != "" {
			secrets = append(secrets, value)
			// A value such as PGOPTIONS's "-c name=secret" carries the secret after an '=' of its own (and base64
			// ends in '=' itself): every part after an '=' is looked for too, for a variable whose name says secret.
			for rest := value; coreSecretWord.MatchString(name) && strings.Contains(rest, "="); {
				rest = rest[strings.Index(rest, "=")+1:]
				if trimmed := strings.TrimRight(rest, "="); trimmed != "" {
					secrets = append(secrets, rest, trimmed)
				}
			}
		}
		return arg + "…"
	}
	secretKey := func(key string) bool {
		return strings.HasPrefix(key, "environment.") || coreSecretWord.MatchString(key)
	}
	// `config set [<instance>] <key> <value>` (and profile set), with any flags: the value after a secret key,
	// whole (it may hold '=' or begin with '-').
	keyValue := map[int]bool{}
	setAt := -1
	for i := 1; i < len(args); i++ {
		if setAt < 0 {
			if args[i] == "set" && (args[i-1] == "config" || args[i-1] == "profile") {
				setAt = i
			}
			continue
		}
		if i+1 < len(args) && !strings.HasPrefix(args[i], "-") && !strings.Contains(args[i], "=") && secretKey(args[i]) {
			keyValue[i+1] = true
			i++
		}
	}
	options := true // a command's own options end at "--"; what follows belongs to the program it runs
	for i, arg := range out {
		if arg == "--" {
			options = false
		}
		previous := ""
		if i > 0 {
			previous = args[i-1]
		}
		switch {
		case keyValue[i]:
			out[i] = "…"
			secrets = append(secrets, arg)
		case options && (previous == "--env" || previous == "-e" || previous == "--setenv" || previous == "-E"):
			out[i] = redactValue(arg)
		case options && (strings.HasPrefix(arg, "--env=") || strings.HasPrefix(arg, "--setenv=")):
			flag := arg[:strings.Index(arg, "=")+1]
			out[i] = flag + redactValue(strings.TrimPrefix(arg, flag))
		case strings.Contains(arg, "=") && secretKey(arg[:strings.Index(arg, "=")]):
			out[i] = redactValue(arg)
		}
	}
	return out, secrets
}

// coreTailOutput keeps the last limit bytes written to it.
type coreTailOutput struct {
	buffer []byte
	limit  int
}

func (w *coreTailOutput) Write(p []byte) (int, error) {
	w.buffer = append(w.buffer, p...)
	if len(w.buffer) > w.limit {
		w.buffer = append(w.buffer[:0], w.buffer[len(w.buffer)-w.limit:]...)
	}
	return len(p), nil
}

func (w *coreTailOutput) String() string { return string(w.buffer) }

// Incus query rejects the global --project option. Its raw API URI must carry
// the same explicit project boundary; ordinary commands retain the CLI option.
func coreNativeIncusArgs(args []string) ([]string, error) {
	if len(args) == 0 {
		return nil, fmt.Errorf("native Incus command required")
	}
	if args[0] != "query" {
		return append([]string{"--force-local", "--project", "default"}, args...), nil
	}
	raw := len(args) == 3 && args[2] == "--raw"
	if len(args) != 2 && !raw {
		return nil, fmt.Errorf("exact native Incus query required")
	}
	u, err := url.ParseRequestURI(args[1])
	if err != nil || u.Scheme != "" || u.Host != "" || u.Fragment != "" || !strings.HasPrefix(u.Path, "/1.0/") || u.RawPath != "" {
		return nil, fmt.Errorf("local native Incus API path required")
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return nil, fmt.Errorf("invalid native Incus query")
	}
	if values, exists := query["project"]; exists && (len(values) != 1 || values[0] != "default") {
		return nil, fmt.Errorf("native Incus query project differs")
	}
	query.Set("project", "default")
	u.RawQuery = query.Encode()
	result := []string{"--force-local", "query", u.String()}
	if raw {
		result = append(result, "--raw")
	}
	return result, nil
}

func (p NativeCoreCheckpoint) capture(ctx context.Context, program string, args ...string) ([]byte, error) {
	if p.Capture != nil {
		return p.Capture(ctx, program, args...)
	}
	return captureCoreNative(ctx, program, args...)
}

func coreCheckpointSnapshot(request string) string {
	return fmt.Sprintf("youeye-core-%x", sha256.Sum256([]byte(request)))[:44]
}

// installedOwners maps every owned container name to whether it must exist. Pointer is optional, and so are the
// containers of an app whose uninstall already deleted them and left `cleanupPending` for a retry, and the retained
// app roots below.
func (p NativeCoreCheckpoint) installedOwners() (map[string]bool, string, error) {
	owned, _, digest, err := p.installedOwnersKeepable()
	return owned, digest, err
}

// verifyAppInventory proves that the apps' ownership records are the ones the checkpoint froze. A record that cannot
// be read, or that this Spine refuses, is told apart from one that changed: the cause is in the error.
func (p NativeCoreCheckpoint) verifyAppInventory(inventory CoreCheckpointInventory, changed string) error {
	_, digest, err := p.installedOwners()
	if err != nil {
		return fmt.Errorf("%s: %w", changed, err)
	}
	if digest != inventory.AppInventorySHA256 {
		return errors.New(changed)
	}
	return nil
}

// installedOwnersKeepable is installedOwners, plus the app containers the checkpoint of an update with no host part
// may leave running: those of an app whose install.json says `databaseMode` `none` or `own` and names no shared
// database or role. Such an app writes nothing the checkpoint captures (its volumes are its own datasets, an own
// PostgreSQL is its own container, its install.json is written by the Control Panel). An app with a database in the
// shared PostgreSQL stays fenced: its role and database are in the cluster-wide catalogs the rollback's security
// fingerprint covers (databaseSecurity), so a change it made during the update would refuse the rollback. An app
// with no `databaseMode` (older installs) stays fenced too, and so does one whose uninstall is pending. So does an
// app with `exec:` sidecars: Spine runs its commands as Incus exec operations (spine/internal/appexec), and the
// checkpoint, health and release steps wait for every Incus operation to settle (requireProviderSettled).
func (p NativeCoreCheckpoint) installedOwnersKeepable() (map[string]bool, map[string]bool, string, error) {
	owned := map[string]bool{corepart.Control: true, corepart.Identity: true, corepart.UI: true, "youeye-postgres": true, "youeye-caddy": true, "youeye-pihole": true, "youeye-pointer": false,
		// Made after an update commits, never inside one (youeye-api, youeye-drive): owned, and optional, as a box may not have them yet.
		corepart.AgentServer: false, "youeye-drive": false}
	keepable := map[string]bool{}
	entries, err := os.ReadDir(p.DataRoot)
	if err != nil {
		return nil, nil, "", err
	}
	hash := sha256.New()
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "app-") {
			continue
		}
		if !entry.IsDir() {
			return nil, nil, "", fmt.Errorf("application ownership path is not a directory")
		}
		if err := p.retainedOwners(entry.Name(), owned, hash); err != nil {
			return nil, nil, "", err
		}
		raw, err := ReadCoreState(filepath.Join(p.DataRoot, entry.Name(), "install.json"), 4<<20)
		if os.IsNotExist(err) {
			continue
		} // retained-only data is not a live writer
		if err != nil {
			return nil, nil, "", err
		}
		var meta struct {
			AppID          string   `json:"appId"`
			CleanupPending bool     `json:"cleanupPending"`
			DatabaseMode   string   `json:"databaseMode"`
			DatabaseName   string   `json:"databaseName"`
			DatabaseUser   string   `json:"databaseUser"`
			ExecSidecars   []string `json:"execSidecars"`
			Containers     []struct {
				ContainerName string `json:"containerName"`
			} `json:"containers"`
			Lifecycle *struct {
				State string `json:"state"`
			} `json:"lifecycleOperation"`
		}
		if json.Unmarshal(raw, &meta) != nil || entry.Name() != "app-"+meta.AppID || meta.AppID == "" || len(meta.Containers) == 0 {
			return nil, nil, "", fmt.Errorf("application ownership metadata is invalid")
		}
		// One that ended with an error ("partial") has nobody working on it: the containers are recorded and brought
		// back as they are now. Any other state is an operation that goes on.
		if meta.Lifecycle != nil && meta.Lifecycle.State != "completed" && meta.Lifecycle.State != "partial" {
			return nil, nil, "", AppUnsettledError{App: meta.AppID}
		}
		keep := (meta.DatabaseMode == "none" || meta.DatabaseMode == "own") && meta.DatabaseName == "" && meta.DatabaseUser == "" && len(meta.ExecSidecars) == 0 && !meta.CleanupPending
		for _, c := range meta.Containers {
			if _, taken := owned[c.ContainerName]; !coreContainerName.MatchString(c.ContainerName) || taken {
				return nil, nil, "", fmt.Errorf("application container ownership is ambiguous")
			}
			owned[c.ContainerName] = !meta.CleanupPending
			if keep {
				keepable[c.ContainerName] = true
			}
		}
		_, _ = hash.Write([]byte(entry.Name() + "\x00"))
		_, _ = hash.Write(raw)
		_, _ = hash.Write([]byte{0})
	}
	return owned, keepable, fmt.Sprintf("%x", hash.Sum(nil)), nil
}

// AppUnsettledError refuses a checkpoint while an app's last start or stop still goes on by its record. Its text is
// what the status and the nightly job's history show (AppUnsettled reads the app back).
type AppUnsettledError struct{ App string }

func (e AppUnsettledError) Error() string {
	return fmt.Sprintf("the last start or stop of %s has not finished", e.App)
}

var appUnsettledText = regexp.MustCompile(`the last start or stop of ([a-z0-9][a-z0-9_.-]*) has not finished`)

// AppUnsettled says whether a step's evidence is an AppUnsettledError, and the id of its app.
func AppUnsettled(evidence string) (string, bool) {
	match := appUnsettledText.FindStringSubmatch(evidence)
	if match == nil {
		return "", false
	}
	return match[1], true
}

// retainedOwners adds the stopped `ye-retained-*` root copies that a keep-data uninstall records in the Control
// Panel's retained.json (control-panel/src/lib/admission/retained-data.ts). They are owned app data, not foreign
// workloads. They are optional: a record still "preparing" may lack some copies, and an "adopted" one may already
// have lost some to cleanup. Like every listed container they are held and fenced, and their stopped power state
// and autostart are restored as recorded; the checkpoint never starts them.
func (p NativeCoreCheckpoint) retainedOwners(dir string, owned map[string]bool, hash io.Writer) error {
	raw, err := ReadCoreState(filepath.Join(p.DataRoot, dir, "retained.json"), 4<<20)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var meta struct {
		AppID         string `json:"appId"`
		RetainedRoots *struct {
			Roots []struct {
				RetainedName string `json:"retainedName"`
			} `json:"roots"`
		} `json:"retainedRoots"`
	}
	if json.Unmarshal(raw, &meta) != nil || dir != "app-"+meta.AppID || meta.AppID == "" || meta.RetainedRoots == nil || len(meta.RetainedRoots.Roots) == 0 || len(meta.RetainedRoots.Roots) > 100 {
		return fmt.Errorf("retained application metadata is invalid")
	}
	for _, root := range meta.RetainedRoots.Roots {
		if _, taken := owned[root.RetainedName]; !strings.HasPrefix(root.RetainedName, "ye-retained-") || !coreContainerName.MatchString(root.RetainedName) || taken {
			return fmt.Errorf("retained application container ownership is ambiguous")
		}
		owned[root.RetainedName] = false
	}
	_, _ = hash.Write([]byte(dir + "/retained.json\x00"))
	_, _ = hash.Write(raw)
	_, _ = hash.Write([]byte{0})
	return nil
}

// settledUpdateCopies adds the stopped recovery copies (`ye-rollback-<operation>-<n>`, see the Control Panel's
// update-provider.ts runtimeReference) that a committed or verified rolled-back app update keeps until its cleanup
// finishes. Such an update no longer blocks a System update (checkQuiescent), so its copies are owned app data, held
// stopped like retained roots, never started. Returns copy name -> operation id, which each copy must carry.
func (p NativeCoreCheckpoint) settledUpdateCopies(owned map[string]bool) (coreUpdateLabels, error) {
	labels := coreUpdateLabels{Copies: map[string]string{}, Finished: map[string]bool{}}
	copies := labels.Copies
	dir := filepath.Join(p.DataRoot, "state", "app-updates", "operations")
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return labels, nil
	}
	if err != nil {
		return labels, err
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := ReadCoreState(filepath.Join(dir, entry.Name()), 4<<20)
		if err != nil {
			return labels, err
		}
		var record struct {
			ID              string          `json:"id"`
			CleanupComplete bool            `json:"cleanupComplete"`
			OriginalRunning map[string]bool `json:"originalRunning"`
			Commit          *struct {
				VerifiedAt string `json:"verifiedAt"`
			} `json:"commit"`
			RollbackVerifiedAt string `json:"rollbackVerifiedAt"`
		}
		if json.Unmarshal(raw, &record) != nil {
			continue
		}
		if record.CleanupComplete {
			labels.Finished[record.ID] = true
			continue
		}
		if settled := (record.Commit != nil && record.Commit.VerifiedAt != "") || record.RollbackVerifiedAt != ""; !settled {
			continue
		}
		// Settled data: the app container (restored by a rollback, or rebuilt by a commit) may carry this operation's
		// labels until cleanup clears them, and only reopen and cleanup remain, which the Control Panel finishes.
		labels.Finished[record.ID] = true
		short := strings.ReplaceAll(record.ID, "-", "")
		if len(short) < 12 || len(record.OriginalRunning) == 0 || len(record.OriginalRunning) > 32 {
			return labels, fmt.Errorf("settled app update record is invalid")
		}
		for i := 0; i < 2*len(record.OriginalRunning); i++ {
			name := fmt.Sprintf("ye-rollback-%s-%d", short[:12], i)
			if _, taken := owned[name]; taken {
				return labels, fmt.Errorf("app update recovery copy ownership is ambiguous")
			}
			owned[name] = false
			copies[name] = record.ID
		}
	}
	return labels, nil
}

// coreUpdateLabels: recovery copies of settled app updates (name -> operation id), and settled or finished operations,
// whose labels an app container may still carry (until cleanup; builds before 0.6.9 left them after a rollback).
type coreUpdateLabels struct {
	Copies   map[string]string
	Finished map[string]bool
}

// pointerPrevious is YouEye AI's old container while the Control Panel replaces it (lib/pointer/runtime.ts).
const pointerPrevious = "youeye-pointer" + corepart.PreviousSuffix

// agentServerPrevious is youeye-api's old container while Spine replaces it (apihost: kept until the new one answers,
// given back by the next Ensure when the replacement was cut short or giving it back failed).
const agentServerPrevious = corepart.AgentServer + corepart.PreviousSuffix

// keptPreviousOwner is what holds a stopped old container the checkpoint leaves where it is ("" for any other name).
func keptPreviousOwner(name string) string {
	switch name {
	case pointerPrevious:
		return "an unfinished YouEye AI update holds it; restart the Control Panel to settle it"
	case agentServerPrevious:
		return "an unfinished replacement of youeye-api holds it; Spine gives it back within a few minutes"
	}
	return ""
}

func coreCheckpointContainers(raw []byte, owned map[string]bool, updates coreUpdateLabels, snapshot string) ([]CoreCheckpointContainer, error) {
	updateCopies := updates.Copies
	var observed []struct {
		Name            string                       `json:"name"`
		Status          string                       `json:"status"`
		Config          map[string]string            `json:"config"`
		ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
	}
	if err := json.Unmarshal(raw, &observed); err != nil {
		return nil, fmt.Errorf("native container inventory is unreadable")
	}
	seen := map[string]bool{}
	var out []CoreCheckpointContainer
	for _, c := range observed {
		if holder := keptPreviousOwner(c.Name); holder != "" {
			// YouEye AI's old container, left by an update of it the Control Panel has not settled yet, or
			// youeye-api's, left by a replacement Spine has not settled yet (each replacement keeps it, stopped, until
			// the new one is proven). Neither holds state of its own (Pointer's is on the host, captured with Data;
			// youeye-api has none) and neither is a writer: the checkpoint leaves it where it is.
			if c.Status != "Stopped" {
				return nil, fmt.Errorf("%s is running: %s", c.Name, holder)
			}
			continue
		}
		if _, ok := owned[c.Name]; !ok || seen[c.Name] || corepart.IdentityOf(c.Config) == "" {
			return nil, fmt.Errorf("foreign or ambiguous container prevents writer closure")
		}
		if c.Status != "Running" && c.Status != "Stopped" {
			return nil, fmt.Errorf("container state is not settled")
		}
		if operation, isCopy := updateCopies[c.Name]; isCopy {
			// A settled update's recovery copy: it must carry exactly that operation and stay stopped.
			if c.Config["user.youeye.update_operation"] != operation || c.Status != "Stopped" || c.Config["user.youeye.core-request"] != "" {
				return nil, fmt.Errorf("app update recovery copy has foreign ownership or is running")
			}
		} else if operation := c.Config["user.youeye.update_operation"]; (operation != "" && !updates.Finished[operation]) || c.Config["user.youeye.core-request"] != "" {
			// A restored app container may keep the labels of its finished rollback; any other label is live work.
			return nil, fmt.Errorf("container belongs to retained maintenance")
		}
		seen[c.Name] = true
		entry := CoreCheckpointContainer{Name: c.Name, UUID: corepart.IdentityOf(c.Config), Running: c.Status == "Running"}
		if value, ok := c.Config["boot.autostart"]; ok {
			entry.Autostart = &value
		}
		if (c.Name == corepart.Control || c.Name == corepart.UI || c.Name == corepart.Identity) && !entry.Running {
			// Replaced, never snapshotted: a part's old container stays as it was until the update commits.
			return nil, fmt.Errorf("core service containers must be operational before an ordinary update")
		}
		if (c.Name == "youeye-postgres" || c.Name == "youeye-caddy" || c.Name == "youeye-pihole") && !entry.Running {
			return nil, fmt.Errorf("required database and networking services must already be running")
		}
		out = append(out, entry)
	}
	for _, name := range []string{corepart.Control, corepart.Identity, corepart.UI, "youeye-postgres", "youeye-caddy", "youeye-pihole"} {
		if !seen[name] {
			return nil, fmt.Errorf("required platform container is missing")
		}
	}
	for name, required := range owned {
		if required && !seen[name] {
			return nil, fmt.Errorf("installed application container is missing")
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Inspect performs read-only native preflight under the global lifecycle hold.
// It records no secret/configuration values and never stops an unknown workload.
func (p NativeCoreCheckpoint) Inspect(ctx context.Context, j CoreJournal) (CoreCheckpointInventory, error) {
	var inventory CoreCheckpointInventory
	if !filepath.IsAbs(p.Root) || !filepath.IsAbs(p.DataRoot) || !filepath.IsAbs(p.StatePath) || !coreRequestPattern.MatchString(j.RequestID) || !validSHA256(j.ManifestSHA256) {
		return inventory, fmt.Errorf("exact native checkpoint roots and request required")
	}
	if !coreContainerName.MatchString(p.Bridge) || len(p.IngressPorts) == 0 || len(p.IngressPorts) > 16 {
		return inventory, fmt.Errorf("observed core bridge and ingress ports required")
	}
	for _, port := range p.IngressPorts {
		if port == 0 {
			return inventory, fmt.Errorf("invalid core ingress port")
		}
	}
	reservation, err := (CoreLifecycleBarrier{Root: filepath.Join(p.DataRoot, "state", "app-updates")}).Read()
	if err != nil || reservation.RequestID != j.RequestID || reservation.ManifestSHA256 != j.ManifestSHA256 {
		return inventory, fmt.Errorf("exact core lifecycle reservation required")
	}
	machine, err := p.observeMachine()
	if err != nil {
		return inventory, err
	}
	if machine != j.Previous.Machine || machine.Validate() != nil {
		return inventory, fmt.Errorf("installed machine changed before checkpoint")
	}
	owned, keepable, digest, err := p.installedOwnersKeepable()
	if err != nil {
		return inventory, err
	}
	copies, err := p.settledUpdateCopies(owned)
	if err != nil {
		return inventory, err
	}
	raw, err := p.capture(ctx, "incus", "list", "--format=json")
	if err != nil {
		return inventory, err
	}
	snapshot := coreCheckpointSnapshot(j.RequestID)
	containers, err := coreCheckpointContainers(raw, owned, copies, snapshot)
	if err != nil {
		return inventory, err
	}
	if !j.RestartRequired {
		for i := range containers {
			containers[i].Kept = coreCheckpointKeepable(containers[i].Name, keepable)
		}
	}
	datasets, err := p.capture(ctx, "zfs", "list", "-H", "-o", "name,mountpoint", "-t", "filesystem")
	if err != nil {
		return inventory, err
	}
	files, err := p.checkpointFileInventory(string(datasets), snapshot)
	if err != nil {
		return inventory, err
	}
	return CoreCheckpointInventory{Schema: "youeye.core-checkpoint-inventory.v1", RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256, Machine: machine, Containers: containers, Files: files, AppInventorySHA256: digest, Bridge: p.Bridge, IngressPorts: append([]uint16{}, p.IngressPorts...)}, nil
}

// coreCheckpointKeepable: the containers an update with no host part leaves running. Caddy and Pi-hole hold no state
// the checkpoint captures; Pi-hole keeps answering the apps' and the household's DNS. The Control Panel, the UI,
// Pointer (their databases and files are captured and restored), youeye-api and youeye-drive (they serve what the
// update changes), the shared PostgreSQL (it runs for the capture
// anyway), retained roots and recovery copies (stopped and held) are never kept. A host update reboots, so it keeps
// nothing (Inspect).
func coreCheckpointKeepable(name string, keepableApps map[string]bool) bool {
	switch name {
	case "youeye-caddy", "youeye-pihole":
		return true
	case corepart.Control, corepart.Identity, corepart.UI, "youeye-postgres", "youeye-pointer", corepart.AgentServer, "youeye-drive":
		return false
	}
	return keepableApps[name] && !strings.HasPrefix(name, "ye-retained-") && !strings.HasPrefix(name, "ye-rollback-")
}

func (p NativeCoreCheckpoint) observeMachine() (CoreMachineIdentity, error) {
	if p.MachineObservation != nil {
		return p.MachineObservation()
	}
	state, err := appliance.LoadState(p.StatePath)
	if err != nil {
		return CoreMachineIdentity{}, fmt.Errorf("native machine state is unavailable")
	}
	_, manifest, err := appliance.Detect()
	if err != nil || manifest == nil {
		return CoreMachineIdentity{}, fmt.Errorf("verified appliance runtime required")
	}
	partitions, err := appliance.DiscoverPartitions()
	if err != nil {
		return CoreMachineIdentity{}, fmt.Errorf("native partition identity is unavailable")
	}
	if err := appliance.ValidateStateContract(*manifest, state, partitions); err != nil {
		return CoreMachineIdentity{}, fmt.Errorf("actual appliance hardware differs from retained state")
	}
	return CoreMachineIdentity{InstallIDRef: state.InstallIDRef, DeviceIDRef: state.DeviceIDRef, ParentDiskID: state.ParentDiskID, StatePartUUID: state.StatePartUUID, DataPartUUID: state.DataPartUUID}, nil
}

func (p NativeCoreCheckpoint) checkpointFileInventory(datasetText, snapshot string) ([]CoreCheckpointFiles, error) {
	var files []CoreCheckpointFiles
	for _, relative := range []string{"control", "config", "ui", "ui-data", "pointer"} {
		entry := CoreCheckpointFiles{Path: relative}
		destination := filepath.Join(p.DataRoot, relative)
		info, err := os.Lstat(destination)
		if os.IsNotExist(err) {
			files = append(files, entry)
			continue
		}
		if err != nil || !info.IsDir() {
			return nil, fmt.Errorf("core persistent path is not a directory")
		}
		entry.Present = true
		for _, line := range strings.Split(strings.TrimSpace(datasetText), "\n") {
			parts := strings.Split(line, "\t")
			if len(parts) != 2 || !filepath.IsAbs(parts[1]) {
				continue
			}
			mount := filepath.Clean(parts[1])
			if mount != p.DataRoot && !strings.HasPrefix(mount, p.DataRoot+"/") {
				continue
			}
			if strings.HasPrefix(mount, destination+"/") {
				return nil, fmt.Errorf("nested core data datasets require explicit checkpoint coverage")
			}
			if (destination == mount || strings.HasPrefix(destination, mount+"/")) && len(mount) > len(entry.Mountpoint) {
				entry.Dataset, entry.Mountpoint, entry.Snapshot = parts[0], mount, snapshot
			}
		}
		if !validCoreDataset(entry.Dataset) {
			return nil, fmt.Errorf("core persistent files lack exact ZFS snapshot coverage")
		}
		files = append(files, entry)
	}
	return files, nil
}

// Resolve the expanded root device so inherited profile changes cannot silently
// move the rollback source to another pool.
func coreRootPool(devices map[string]map[string]string) (string, error) {
	pool := ""
	for _, d := range devices {
		if d["type"] != "disk" || d["path"] != "/" {
			continue
		}
		if pool != "" || !coreContainerName.MatchString(d["pool"]) {
			return "", fmt.Errorf("core root storage identity is ambiguous")
		}
		pool = d["pool"]
	}
	if pool == "" {
		return "", fmt.Errorf("core root storage identity is missing")
	}
	return pool, nil
}
