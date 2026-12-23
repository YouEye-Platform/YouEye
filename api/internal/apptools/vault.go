package apptools

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// DefaultVaultDir is where Spine mounts the people's app keys, read-only.
const DefaultVaultDir = "/var/lib/youeye-api/vault"

// VaultSchema is the schema of a vault entry.
const VaultSchema = "youeye.vault-entry.v1"

const maxVaultEntry = 64 << 10

var (
	appID    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	personID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
)

// Errors of Vault.Key.
var (
	// ErrNoKey: the person has no usable key for the app (none made yet, or an entry for another key kind).
	ErrNoKey = errors.New("no key for this app")
	// ErrKeyRefused: the app refused the person's key; a new one must be made.
	ErrKeyRefused = errors.New("the app refused the key")
)

// Vault reads the people's app keys: <Dir>/<app>/<person>. It reads the file at every call, so a key removed in
// Settings stops at once.
type Vault struct {
	Dir string
}

type vaultEntry struct {
	Schema    string          `json:"schema"`
	App       string          `json:"app"`
	Person    string          `json:"person"`
	Auth      string          `json:"auth"`
	Key       string          `json:"key"`
	RefusedAt json.RawMessage `json:"refused_at"`
}

// Key is the person's key for the app's key kind authID.
func (v Vault) Key(app, person, authID string) (string, error) {
	if !appID.MatchString(app) || !personID.MatchString(person) {
		return "", ErrNoKey
	}
	dir := v.Dir
	if dir == "" {
		dir = DefaultVaultDir
	}
	path := filepath.Join(dir, app, person)
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", ErrNoKey
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("vault entry %s/%s is not a file", app, person)
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, maxVaultEntry+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxVaultEntry {
		return "", fmt.Errorf("vault entry %s/%s is over 64 KiB", app, person)
	}
	var entry vaultEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		return "", fmt.Errorf("vault entry %s/%s is not JSON: %w", app, person, err)
	}
	if entry.Schema != VaultSchema || entry.App != app || entry.Person != person || entry.Auth != authID {
		return "", ErrNoKey
	}
	if refused := strings.TrimSpace(string(entry.RefusedAt)); refused != "" && refused != "null" && refused != `""` {
		return "", ErrKeyRefused
	}
	if entry.Key == "" || strings.ContainsFunc(entry.Key, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
		return "", ErrNoKey
	}
	return entry.Key, nil
}
