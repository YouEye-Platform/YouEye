package systemupdate

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
)

type copyAuthorityFile struct {
	Container    string      `json:"container,omitempty"`
	Path         string      `json:"path"`
	SourceSHA256 string      `json:"source_sha256"`
	Content      string      `json:"content"`
	Mode         os.FileMode `json:"mode"`
}
type copyAuthorityJournal struct {
	Schema   string              `json:"schema"`
	Request  CoreCopyRequest     `json:"request"`
	Files    []copyAuthorityFile `json:"files"`
	Prepared bool                `json:"prepared"`
}

// PrepareIndependentCopyRuntimeAuthority replaces host/CP/UI/Pointer machine
// secrets while all inherited containers are stopped. This is an intermediate
// phase: Identity database authority, Incus trust, Names and app credentials
// still require their owning coordinators before any network release.
func (m CoreManager) PrepareIndependentCopyRuntimeAuthority(ctx context.Context, request CoreCopyRequest, b CoreLifecycleBarrier, p NativeCoreCheckpoint, observeHardware func() (string, error)) error {
	if request.Validate() != nil || observeHardware == nil || !filepath.IsAbs(p.DataRoot) {
		return fmt.Errorf("exact native runtime copy context required")
	}
	hardware, err := observeHardware()
	if err != nil || hardware != request.DestinationHardware {
		return fmt.Errorf("runtime copy reached different hardware")
	}
	unlock, err := m.lockCoreRaw()
	if err != nil {
		return err
	}
	defer unlock()
	admitted, err := m.readCopy()
	if err != nil || admitted.Request != request || admitted.Phase != "verifying" {
		return fmt.Errorf("native copy admission required")
	}
	reservation, err := b.ReadCopy()
	if err != nil || reservation.Role != "destination" || reservation.Request != request {
		return fmt.Errorf("destination lifecycle reservation required")
	}
	source, err := m.ReadCopySource(request)
	if err != nil || !source.Quiesced {
		return fmt.Errorf("quiesced source inventory required")
	}
	if err = verifyCopyStoppedRuntime(ctx, p, source); err != nil {
		return err
	}
	journalPath := filepath.Join(m.Root, "copy-runtime-authority.json")
	var j copyAuthorityJournal
	raw, err := ReadCoreState(journalPath, 2<<20)
	if err == nil {
		if json.Unmarshal(raw, &j) != nil || j.Schema != "youeye.copy-runtime-authority.v1" || j.Request.Validate() != nil {
			return fmt.Errorf("invalid runtime authority journal")
		}
		if j.Request != request {
			var previous CoreCopyJournal
			prior, e := ReadCoreState(filepath.Join(m.Root, "copy-history", j.Request.RequestID+".json"), 4<<20)
			if e != nil || json.Unmarshal(prior, &previous) != nil || previous.Request != j.Request || previous.Phase != "committed" || j.Request.DestinationHardware != request.SourceHardware || !j.Prepared {
				return fmt.Errorf("another copy owns runtime authority")
			}
			// Repeated copies replace old private preparation material; the public
			// committed copy receipt retains the earlier provenance.
			err = os.ErrNotExist
		}
	}
	if errors.Is(err, os.ErrNotExist) {
		current, e := inspectCopyRuntimeAuthority(ctx, p)
		if e != nil || current != source.Resources.RuntimeAuthoritySHA256 {
			return fmt.Errorf("copied runtime authority differs from frozen source inventory")
		}
		files, e := prepareCopyAuthorityFiles(ctx, p)
		if e != nil {
			return e
		}
		j = copyAuthorityJournal{Schema: "youeye.copy-runtime-authority.v1", Request: request, Files: files}
		raw, e = json.Marshal(j)
		if e != nil {
			return e
		}
		if e = atomicWrite(journalPath, raw, 0600); e != nil {
			return e
		}
	} else if err != nil {
		return err
	}
	if err = validateCopyAuthorityFiles(j.Files, p.DataRoot); err != nil {
		return err
	}
	for _, file := range j.Files {
		current, e := readCopyAuthorityFile(ctx, p, file)
		if e != nil {
			return e
		}
		if string(current) == file.Content {
			continue
		}
		if copyAuthorityDigest(current) != file.SourceSHA256 {
			return fmt.Errorf("runtime authority changed outside copy preparation")
		}
		e = copyAuthorityWrite(file.Path, []byte(file.Content), file.Mode)
		if e != nil {
			return fmt.Errorf("runtime authority write requires reconciliation")
		}
		after, e := readCopyAuthorityFile(ctx, p, file)
		if e != nil || string(after) != file.Content {
			return fmt.Errorf("runtime authority did not read back")
		}
	}
	if !j.Prepared {
		// These private CP replay journals can contain the source's current app
		// passwords and tokens after a copy-of-copy. Containers are stopped and
		// no destination platform phase has begun. Keep public native receipts,
		// but never carry prior private preparation material into the new guest.
		if err = removeInheritedCopyJournals(filepath.Join(p.DataRoot, "state", "independent-copies")); err != nil {
			return err
		}
		// youeye-api's keys (its own two and their copies at YouEye ID and the dashboard) are the source box's: drop
		// them, and Spine makes new ones before it starts youeye-api on this box. They are optional (a box made
		// before youeye-api has none), so they are not copy authority targets.
		if err = removeCopyAgentServerKeys(); err != nil {
			return err
		}
	}
	j.Prepared = true
	raw, err = json.Marshal(j)
	if err != nil {
		return err
	}
	return atomicWrite(journalPath, raw, 0600)
}

// copyAgentServerKeys are youeye-api's keys (spine/internal/apihost).
func copyAgentServerKeys() []string {
	return []string{
		filepath.Join(corepart.APIEtc(), "identity-token"),
		filepath.Join(corepart.APIEtc(), "ui-token"),
		filepath.Join(corepart.IdentityEtc(), "api-token"),
		filepath.Join(corepart.UIEtc(), "agent-bridge-token"),
		filepath.Join(corepart.APIEtc(), "control-token"),
		filepath.Join(corepart.ControlEtc(), "agent-door-token"),
	}
}

func removeCopyAgentServerKeys() error {
	for _, path := range copyAgentServerKeys() {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove the source box's youeye-api key: %w", err)
		}
	}
	return nil
}

func removeInheritedCopyJournals(directory string) error {
	info, err := os.Lstat(directory)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !info.IsDir() {
		return fmt.Errorf("inherited private copy journal directory is unsafe")
	}
	if err = os.RemoveAll(directory); err != nil {
		return err
	}
	parent, err := os.Open(filepath.Dir(directory))
	if err != nil {
		return err
	}
	defer parent.Close()
	return parent.Sync()
}

func copyAuthorityDigest(raw []byte) string { return fmt.Sprintf("%x", sha256.Sum256(raw)) }

func inspectCopyRuntimeAuthority(ctx context.Context, p NativeCoreCheckpoint) (string, error) {
	files, err := prepareCopyAuthorityFiles(ctx, p)
	if err != nil {
		return "", err
	}
	// Hash the original bindings only. Generated replacement material is not
	// persisted or returned by this read-only source observation.
	for i := range files {
		files[i].Content = ""
	}
	raw, err := json.Marshal(files)
	if err != nil {
		return "", err
	}
	return copyAuthorityDigest(raw), nil
}

func verifyCopyStoppedRuntime(ctx context.Context, p NativeCoreCheckpoint, source CopySourceContext) error {
	raw, err := p.capture(ctx, "incus", "list", "--format=json")
	if err != nil {
		return fmt.Errorf("copy runtime observation unavailable")
	}
	var actual []struct {
		Name   string            `json:"name"`
		Status string            `json:"status"`
		Config map[string]string `json:"config"`
	}
	if json.Unmarshal(raw, &actual) != nil || len(actual) != len(source.Resources.Containers) {
		return fmt.Errorf("copy runtime set changed")
	}
	seen := map[string]bool{}
	for _, c := range actual {
		found := false
		for _, expected := range source.Resources.Containers {
			if c.Name == expected.Name && corepart.IdentityOf(c.Config) == expected.UUID {
				found = true
				break
			}
		}
		if !found || seen[c.Name] || c.Status != "Stopped" || c.Config["boot.autostart"] != "false" {
			return fmt.Errorf("copy runtime must remain stopped with automatic startup disabled")
		}
		seen[c.Name] = true
	}
	return nil
}

func readCopyAuthorityFile(ctx context.Context, p NativeCoreCheckpoint, file copyAuthorityFile) ([]byte, error) {
	if file.Container != "" {
		// Every core part's files are in its host folder now; a journal naming a file inside a container is not ours.
		return nil, fmt.Errorf("copied runtime configuration unavailable")
	}
	raw, err := ReadCoreState(file.Path, 1<<20)
	if err != nil {
		return nil, fmt.Errorf("protected copied runtime configuration unavailable")
	}
	return raw, nil
}

// copyAuthorityWrite writes a prepared file (tests replace it to cut a preparation short).
var copyAuthorityWrite = atomicWrite

func copyAuthorityTargets(root string) []copyAuthorityFile {
	// The core containers' own files are in their host folders (corepart): the Control Panel's and YouEye ID's on
	// State, the dashboard's on Data.
	control := func(name string) string { return filepath.Join(corepart.ControlEtc(), name) }
	identity := func(name string) string { return filepath.Join(corepart.IdentityEtc(), name) }
	ui := func(name string) string { return filepath.Join(corepart.UIEtc(), name) }
	return []copyAuthorityFile{
		{Path: filepath.Join(root, "control/.deploy_secret"), Mode: 0600},
		{Path: filepath.Join(root, "control/.bridge_token"), Mode: 0600},
		{Path: filepath.Join(root, "config/cli-token"), Mode: 0600},
		{Path: filepath.Join(root, "pointer/.jwt_secret"), Mode: 0600},
		{Path: filepath.Join(root, "pointer/.encryption_secret"), Mode: 0600},
		{Path: filepath.Join(root, "ui/.env"), Mode: 0600},
		{Path: control("control.env"), Mode: 0600},
		{Path: identity("id.env"), Mode: 0600},
		{Path: control("ui-bridge-token"), Mode: 0600},
		{Path: control("cli-token"), Mode: 0600},
		{Path: ui("ui-bridge-token"), Mode: 0600},
		{Path: ui("ui.env"), Mode: 0600},
		{Path: filepath.Join(root, "pihole/.web_password"), Mode: 0600},
		{Path: filepath.Join(root, "postgres/.pg_password"), Mode: 0600},
		// YouEye AI's managed configuration, in its host folder on Data (its container reads it at start).
		{Path: filepath.Join(root, "pointer/etc/pointer.env"), Mode: 0600},
		// YouEye ID's own database logins: their passwords, and youeye-id's runtime login, which names the runtime
		// password; then the token of its internal API, the Control Panel's and youeye-id's copy.
		{Path: identityplace.OwnerPasswordPath(root), Mode: 0600},
		{Path: identityplace.AppPasswordPath(root), Mode: 0600},
		{Path: identity("database.url"), Mode: 0600},
		{Path: identityplace.ServiceTokenPath(root), Mode: 0600},
		{Path: identity("service-token"), Mode: 0600},
	}
}

// The positions of YouEye ID's database logins in copyAuthorityTargets.
const (
	copyIdentityOwnerSecret      = 15
	copyIdentityAppSecret        = 16
	copyIdentityDatabaseURL      = 17
	copyIdentityServiceToken     = 18
	copyIdentityServiceTokenCopy = 19
)

func validateCopyAuthorityFiles(files []copyAuthorityFile, root string) error {
	expected := copyAuthorityTargets(root)
	if len(files) != len(expected) {
		return fmt.Errorf("runtime authority inventory changed")
	}
	for i, f := range files {
		want := expected[i]
		if f.Path != want.Path || f.Container != want.Container || f.Mode != want.Mode || !validSHA256(f.SourceSHA256) || f.Content == "" || len(f.Content) > 1<<20 {
			return fmt.Errorf("invalid copied runtime authority target")
		}
	}
	return nil
}
func prepareCopyAuthorityFiles(ctx context.Context, p NativeCoreCheckpoint) ([]copyAuthorityFile, error) {
	secrets := map[string]string{}
	for _, name := range []string{"deploy", "bridge", "cli", "pointer-jwt", "pointer-encryption", "ui-jwt", "cp-jwt", "identity-jwt", "pihole", "postgres", "identity-owner", "identity-app", "identity-service"} {
		var data [32]byte
		if _, err := rand.Read(data[:]); err != nil {
			return nil, err
		}
		secrets[name] = hex.EncodeToString(data[:])
	}
	files := copyAuthorityTargets(p.DataRoot)
	for i := range files {
		file := &files[i]
		raw, err := readCopyAuthorityFile(ctx, p, *file)
		if err != nil {
			return nil, err
		}
		file.SourceSHA256 = copyAuthorityDigest(raw)
		var value string
		switch i {
		case 0:
			value = secrets["deploy"]
		case 1, 8, 10:
			value = secrets["bridge"]
		case 2, 9:
			value = secrets["cli"]
		case 3:
			value = secrets["pointer-jwt"]
		case 4:
			value = secrets["pointer-encryption"]
		case 5, 11:
			value, err = replaceCopyEnvironment(string(raw), "", map[string]string{"JWT_SECRET": secrets["ui-jwt"]})
			if err == nil {
				value, err = replaceCopyDatabaseURL(value, secrets["postgres"], "youeye_ui")
			}
		case 6:
			value, err = replaceCopyEnvironment(string(raw), "", map[string]string{"JWT_SECRET": secrets["cp-jwt"], "TEST_ADMIN_SECRET": secrets["deploy"]})
		case 13:
			value = secrets["postgres"]
		case 14:
			value, err = replaceCopyEnvironment(string(raw), "", map[string]string{"JWT_SECRET": secrets["pointer-jwt"], "ENCRYPTION_SECRET": secrets["pointer-encryption"]})
			if err == nil {
				value, err = replaceCopyDatabaseURL(value, secrets["postgres"], "pointer")
			}
		case 12:
			value = secrets["pihole"]
		case 7:
			value, err = replaceCopyEnvironment(string(raw), "", map[string]string{"JWT_SECRET": secrets["identity-jwt"]})
		case copyIdentityOwnerSecret:
			value = secrets["identity-owner"]
		case copyIdentityAppSecret:
			value = secrets["identity-app"]
		case copyIdentityDatabaseURL:
			value, err = replaceCopyIdentityDatabaseURL(string(raw), secrets["identity-app"])
		case copyIdentityServiceToken, copyIdentityServiceTokenCopy:
			value = secrets["identity-service"] + "\n"
		}
		if err != nil {
			return nil, err
		}
		file.Content = value
	}
	return files, nil
}

// replaceCopyIdentityDatabaseURL gives youeye-id's runtime login (one line, identityhost.DatabaseURL) the new password,
// keeping its login, address and database.
func replaceCopyIdentityDatabaseURL(raw, password string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "postgresql" || u.User == nil || u.User.Username() != "youeye_id_app" || u.Hostname() == "" || u.Path != "/youeye_id" || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("unsupported copied YouEye ID database binding")
	}
	if old, ok := u.User.Password(); !ok || old == "" {
		return "", fmt.Errorf("copied YouEye ID database credential missing")
	}
	u.User = url.UserPassword("youeye_id_app", password)
	return u.String() + "\n", nil
}

// Replace only exact declared credentials. Unsupported/missing/duplicate
// declarations reject instead of appending a guessed systemd override.
func replaceCopyEnvironment(raw, prefix string, values map[string]string) (string, error) {
	lines := strings.Split(raw, "\n")
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		needle := prefix + key + "="
		count := 0
		for i, line := range lines {
			if strings.HasPrefix(line, needle) {
				count++
				if strings.TrimPrefix(line, needle) == "" {
					return "", fmt.Errorf("copied credential is empty")
				}
				switch quoteOf(strings.TrimPrefix(line, needle)) {
				case '"':
					// YouEye AI's env file double-quotes every value (Bun reads it); the new value keeps that form.
					lines[i] = needle + `"` + strings.ReplaceAll(values[key], "$", `\$`) + `"`
				case '\'':
					// The core parts' env files (corepart.Env.Render) single-quote every value, taken as it is.
					if strings.ContainsAny(values[key], "'\r\n") {
						return "", fmt.Errorf("copied credential cannot be single-quoted")
					}
					lines[i] = needle + "'" + values[key] + "'"
				default:
					lines[i] = needle + values[key]
				}
			}
		}
		if count != 1 {
			return "", fmt.Errorf("copied credential declaration is not exact")
		}
	}
	return strings.Join(lines, "\n"), nil
}

// quoteOf is the quote character an env file value is written in: a double quote (YouEye AI's file), a single
// quote (the core parts' files, corepart.Env.Render), or 0 for a bare value.
func quoteOf(value string) byte {
	if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
		return value[0]
	}
	return 0
}

// envValue is an env file value as its reader sees it: a double-quoted one without its quotes and with `\$` read as
// `$` (YouEye AI's file, which Bun reads); a single-quoted one without its quotes, taken as it is (Node's
// --env-file, what corepart.Env.Render writes); a bare one as written. So a value reads the same whichever of
// these forms a later writer (corepart.WriteEnv) puts it in.
func envValue(value string) string {
	switch quoteOf(value) {
	case '"':
		return strings.ReplaceAll(value[1:len(value)-1], `\$`, "$")
	case '\'':
		return value[1 : len(value)-1]
	}
	return value
}

// Keep the exact local database/user/address. Only the machine password changes.
func replaceCopyDatabaseURL(raw, password, database string) (string, error) {
	var before string
	for _, line := range strings.Split(raw, "\n") {
		if strings.HasPrefix(line, "DATABASE_URL=") {
			if before != "" {
				return "", fmt.Errorf("ambiguous copied database binding")
			}
			before = envValue(strings.TrimPrefix(line, "DATABASE_URL="))
		}
	}
	u, err := url.Parse(before)
	if err != nil || (u.Scheme != "postgresql" && u.Scheme != "postgres") || u.User == nil || u.User.Username() != "youeye" || u.Hostname() == "" || u.Path != "/"+database || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("unsupported copied platform database binding")
	}
	if old, ok := u.User.Password(); !ok || old == "" {
		return "", fmt.Errorf("copied platform database credential missing")
	}
	u.User = url.UserPassword("youeye", password)
	return replaceCopyEnvironment(raw, "", map[string]string{"DATABASE_URL": u.String()})
}
