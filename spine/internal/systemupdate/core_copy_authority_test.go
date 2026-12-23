package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
)

func TestIndependentCopyRuntimeAuthorityRetainsGeneratedValuesAfterInterruption(t *testing.T) {
	copyRuntimeAuthorityFixture(t)
}

// YouEye ID's two database passwords, youeye-id's runtime login and the token of its internal API are new too.
func TestIndependentCopyRuntimeAuthorityReplacesYouEyeIDsDatabaseLogins(t *testing.T) {
	dataRoot, files := copyRuntimeAuthorityFixture(t)
	if len(files) != copyIdentityServiceTokenCopy+1 || files[copyIdentityOwnerSecret].Path != identityplace.OwnerPasswordPath(dataRoot) ||
		files[copyIdentityAppSecret].Path != identityplace.AppPasswordPath(dataRoot) || files[copyIdentityDatabaseURL].Path != filepath.Join(corepart.IdentityEtc(), "database.url") {
		t.Fatalf("YouEye ID's logins are not in the copy's authority: %+v", files)
	}
	app, err := os.ReadFile(identityplace.AppPasswordPath(dataRoot))
	if err != nil || len(app) != 64 {
		t.Fatal("the runtime login's new password", err)
	}
	if got := files[copyIdentityDatabaseURL].Content; got != "postgresql://youeye_id_app:"+string(app)+"@10.0.0.4:5432/youeye_id\n" {
		t.Fatalf("youeye-id's runtime login: %q", got)
	}
	token, copied := files[copyIdentityServiceToken], files[copyIdentityServiceTokenCopy]
	if token.Path != identityplace.ServiceTokenPath(dataRoot) || token.Container != "" || copied.Container != "" ||
		copied.Path != filepath.Join(corepart.IdentityEtc(), "service-token") || token.Content != copied.Content || !validCopyServiceToken(token.Content) ||
		token.Content == "synthetic-source-secret" {
		t.Fatalf("the internal API's token is not one new value in both places: %+v %+v", token, copied)
	}
	if _, err := replaceCopyIdentityDatabaseURL("postgresql://youeye:x@10.0.0.4:5432/youeye_id\n", "fresh"); err == nil {
		t.Fatal("accepted another login in youeye-id's database binding")
	}
}

func copyRuntimeAuthorityFixture(t *testing.T) (string, []copyAuthorityFile) {
	t.Helper()
	useCoreFolders(t)
	selection, root := copyFixture(t)
	m := CoreManager{Root: filepath.Join(root, "core")}
	receipt, err := m.Initialize(context.Background(), selection, checksum(selection.Raw), func(context.Context, releasecache.CoreRelease) (CoreMachineIdentity, string, error) {
		return CoreMachineIdentity{InstallIDRef: "install:source", DeviceIDRef: "device:source", ParentDiskID: "disk:source", StatePartUUID: "state", DataPartUUID: "data"}, "fixture", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	request := CoreCopyRequest{RequestID: "copy-runtime", SourceHardware: "smbios:11111111-1111-1111-1111-111111111111", DestinationHardware: "smbios:22222222-2222-2222-2222-222222222222", SourceReceiptSHA256: CoreReceiptDigest(receipt), ManifestSHA256: receipt.ManifestSHA256}
	actual := request.SourceHardware
	observe := func() (string, error) { return actual, nil }
	b := CoreLifecycleBarrier{Root: filepath.Join(root, "apps")}
	if err = b.BeginCopy(request, "source", observe); err != nil {
		t.Fatal(err)
	}
	dataRoot := filepath.Join(root, "data")
	privateJournal := filepath.Join(dataRoot, "state", "independent-copies", "prior.json")
	if err = os.MkdirAll(filepath.Dir(privateJournal), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(privateJournal, []byte("synthetic inherited source password"), 0600); err != nil {
		t.Fatal(err)
	}
	original := map[string]string{}
	for _, f := range copyAuthorityTargets(dataRoot) {
		value := "synthetic-source-secret"
		if f.Path == filepath.Join(corepart.IdentityEtc(), "database.url") {
			value = "postgresql://youeye_id_app:source-app@10.0.0.4:5432/youeye_id\n"
		}
		if strings.HasSuffix(f.Path, ".env") {
			// The core parts' env files are what corepart.Env.Render writes: every value single-quoted.
			rendered, e := corepart.Env{{"JWT_SECRET", "source-jwt"}, {"TEST_ADMIN_SECRET", "source-deploy"},
				{"DATABASE_URL", "postgresql://youeye:synthetic-source-db@youeye-postgres.internal:5432/youeye_ui"}}.Render()
			if e != nil {
				t.Fatal(e)
			}
			value = string(rendered)
		}
		if f.Path == filepath.Join(dataRoot, "pointer/etc/pointer.env") {
			// YouEye AI's file quotes its values (Bun reads it).
			value = "JWT_SECRET=\"source-pointer-jwt\"\nENCRYPTION_SECRET=\"source-pointer-encryption\"\nDATABASE_URL=\"postgresql://youeye:synthetic-source-db@youeye-postgres.internal:5432/pointer\"\nPOINTER_ISSUER=\"https://id.example\"\n"
		}
		original[f.Path] = value
		if err = os.MkdirAll(filepath.Dir(f.Path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(f.Path, []byte(value), f.Mode); err != nil {
			t.Fatal(err)
		}
	}
	resources := CopyResourceInventory{Schema: "youeye.copy-resources.v1", AppInventorySHA256: checksum([]byte("apps"))}
	var rows []any
	for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui", "youeye-postgres", "youeye-caddy", "youeye-pihole", "youeye-pointer"} {
		resources.Containers = append(resources.Containers, CoreCheckpointContainer{Name: name, UUID: "fixture-" + name, Running: true})
		rows = append(rows, map[string]any{"name": name, "status": "Stopped", "config": map[string]string{"volatile.uuid": "fixture-" + name, "boot.autostart": "false"}})
	}
	interrupt := true
	saved := copyAuthorityWrite
	t.Cleanup(func() { copyAuthorityWrite = saved })
	pointerEnv := filepath.Join(dataRoot, "pointer/etc/pointer.env")
	copyAuthorityWrite = func(path string, raw []byte, mode os.FileMode) error {
		if err := saved(path, raw, mode); err != nil {
			return err
		}
		// The write lands, its acknowledgement is lost: the next run must find the values it generated.
		if interrupt && path == pointerEnv {
			interrupt = false
			return fmt.Errorf("lost fixture acknowledgement")
		}
		return nil
	}
	p := NativeCoreCheckpoint{DataRoot: dataRoot, Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program != "incus" || args[0] != "list" {
			t.Fatal("unexpected command", program, args)
		}
		return json.Marshal(rows)
	}}
	resources.RuntimeAuthoritySHA256, err = inspectCopyRuntimeAuthority(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(resources)
	resources.SHA256 = checksum(raw)
	if err = m.SaveCopySource(request, b, resources, json.RawMessage(`{"schema":"fixture"}`)); err != nil {
		t.Fatal(err)
	}
	source, err := m.ReadCopySource(request)
	if err != nil {
		t.Fatal(err)
	}
	source.Quiesced = true
	raw, _ = json.Marshal(source)
	if err = atomicWrite(filepath.Join(m.Root, "copy-source.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	// youeye-api's keys are the source box's too: the destination drops them and Spine makes new ones.
	for _, path := range copyAgentServerKeys() {
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, []byte(strings.Repeat("a", 64)+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	actual = request.DestinationHardware
	if err = b.BeginCopy(request, "destination", observe); err != nil {
		t.Fatal(err)
	}
	if err = m.BeginIndependentCopy(request, observe); err != nil {
		t.Fatal(err)
	}
	if err = m.PrepareIndependentCopyRuntimeAuthority(context.Background(), request, b, p, observe); err == nil {
		t.Fatal("lost acknowledgement was success")
	}
	first, _ := os.ReadFile(filepath.Join(dataRoot, "config/cli-token"))
	if err = m.PrepareIndependentCopyRuntimeAuthority(context.Background(), request, b, p, observe); err != nil {
		t.Fatal(err)
	}
	second, _ := os.ReadFile(filepath.Join(dataRoot, "config/cli-token"))
	if _, err = os.Lstat(privateJournal); !os.IsNotExist(err) {
		t.Fatal("inherited private copy journal survived", err)
	}
	for _, path := range copyAgentServerKeys() {
		if _, err = os.Lstat(path); !os.IsNotExist(err) {
			t.Fatal("the source box's youeye-api key survived", path, err)
		}
		// Spine's new key, made after the host phase, survives a repeated host phase.
		if err = os.WriteFile(path, []byte("destination key\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// Later destination platform journals must survive a repeated host phase.
	if err = os.MkdirAll(filepath.Dir(privateJournal), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(privateJournal, []byte("current destination journal"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = m.PrepareIndependentCopyRuntimeAuthority(context.Background(), request, b, p, observe); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(privateJournal); err != nil || string(raw) != "current destination journal" {
		t.Fatal("retry removed current journal", err)
	}
	for _, path := range copyAgentServerKeys() {
		if raw, err := os.ReadFile(path); err != nil || string(raw) != "destination key\n" {
			t.Fatal("retry removed the destination's youeye-api key", path, err)
		}
	}
	if string(first) != string(second) || string(second) == original[filepath.Join(dataRoot, "config/cli-token")] {
		t.Fatal("retry regenerated or retained inherited authority")
	}
	for _, file := range copyAuthorityTargets(dataRoot) {
		current, e := readCopyAuthorityFile(context.Background(), p, file)
		if e != nil || string(current) == original[file.Path] {
			t.Fatal("inherited authority remained", file.Container, file.Path, e)
		}
	}
	// YouEye AI's file keeps its quoted form and the rest of its settings; the database login is the new one.
	if env, _ := os.ReadFile(pointerEnv); !regexp.MustCompile(`^JWT_SECRET="[0-9a-f]{64}"\nENCRYPTION_SECRET="[0-9a-f]{64}"\nDATABASE_URL="postgresql://youeye:[0-9a-f]{64}@youeye-postgres.internal:5432/pointer"\nPOINTER_ISSUER="https://id.example"\n$`).Match(env) {
		t.Fatalf("YouEye AI's env file: %q", env)
	}
	if env, _ := os.ReadFile(filepath.Join(corepart.UIEtc(), "ui.env")); !strings.Contains(string(env), "@youeye-postgres.internal:5432/youeye_ui") {
		t.Fatal("ordinary configuration changed")
	}
	if err = os.WriteFile(filepath.Join(corepart.ControlEtc(), "cli-token"), []byte("unrelated-new-authority"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = m.PrepareIndependentCopyRuntimeAuthority(context.Background(), request, b, p, observe); err == nil {
		t.Fatal("overwrote unrelated authority on replay")
	}
	var j copyAuthorityJournal
	raw, err = os.ReadFile(filepath.Join(m.Root, "copy-runtime-authority.json"))
	if err != nil || json.Unmarshal(raw, &j) != nil {
		t.Fatal("the copy's authority journal", err)
	}
	return dataRoot, j.Files
}

// The core parts' env files keep their single-quoted form, and a later corepart.WriteEnv of the same values (a new
// address of the copy, say) is no change of authority.
func TestIndependentCopyRuntimeAuthoritySurvivesCorepartRewrites(t *testing.T) {
	_, files := copyRuntimeAuthorityFixture(t)
	checked := 0
	for _, f := range files {
		if !strings.HasSuffix(f.Path, ".env") || strings.HasSuffix(f.Path, "pointer.env") {
			continue
		}
		raw, err := os.ReadFile(f.Path)
		if err != nil {
			t.Fatal(err)
		}
		if !regexp.MustCompile(`(?m)^JWT_SECRET='[0-9a-f]{64}'$`).Match(raw) {
			t.Fatalf("%s lost its quoted form: %q", f.Path, raw)
		}
		env := corepart.ParseEnv(raw)
		if db, ok := env.Get("DATABASE_URL"); ok && !strings.HasPrefix(db, "postgresql://youeye:") {
			t.Fatalf("%s: unreadable database binding %q", f.Path, db)
		}
		if _, err := corepart.WriteEnv(f.Path, env.Set("YOUEYE_HOST_IP", "10.0.0.9")); err != nil {
			t.Fatal(err)
		}
		current, _ := os.ReadFile(f.Path)
		want, e1 := copyEnvironmentAuthority(f.Content, "")
		got, e2 := copyEnvironmentAuthority(string(current), "")
		if e1 != nil || e2 != nil {
			t.Fatal(e1, e2)
		}
		for key, value := range want {
			if got[key] != value {
				t.Fatalf("%s: %s reads %q after a rewrite, the copy wrote %q", f.Path, key, got[key], value)
			}
		}
		checked++
	}
	if checked < 3 {
		t.Fatalf("checked %d core env files", checked)
	}
	// A bare value reads as written; a single-quoted one is taken as it is.
	if envValue(`'a$b'`) != "a$b" || envValue(`"a\$b"`) != "a$b" || envValue("a'") != "a'" {
		t.Fatal("env values are read wrong")
	}
}

func TestIndependentCopyCredentialDeclarationRejectsAmbiguity(t *testing.T) {
	for _, raw := range []string{"[Service]\n", "Environment=JWT_SECRET=\n", "Environment=JWT_SECRET=one\nEnvironment=JWT_SECRET=two\n"} {
		if _, err := replaceCopyEnvironment(raw, "Environment=", map[string]string{"JWT_SECRET": "fresh"}); err == nil {
			t.Fatal("accepted ambiguous credential")
		}
	}
}

func TestTheCopySetsYouEyeIDsDatabasePasswords(t *testing.T) {
	dataRoot := t.TempDir()
	files := copyAuthorityTargets(dataRoot)
	if err := os.MkdirAll(filepath.Join(dataRoot, "postgres"), 0700); err != nil {
		t.Fatal(err)
	}
	files[copyIdentityOwnerSecret].Content, files[copyIdentityAppSecret].Content = "new-owner", "new-app"
	for _, i := range []int{copyIdentityOwnerSecret, copyIdentityAppSecret} {
		if err := os.WriteFile(files[i].Path, []byte(files[i].Content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var roles []string
	p := NativeCoreCheckpoint{DataRoot: dataRoot, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if program != "incus" || args[1] != "youeye-postgres" || strings.Contains(joined, "new-owner") || strings.Contains(joined, "new-app") {
			t.Fatalf("unexpected or revealing command: %s", args[0])
		}
		for _, role := range []string{"youeye_id_owner", "youeye_id_app"} {
			if strings.Contains(joined, "ALTER ROLE "+role+" PASSWORD") {
				roles = append(roles, role)
			}
		}
		return nil, nil
	}}
	if err := setCopyIdentityPasswords(context.Background(), p, files); err != nil {
		t.Fatal(err)
	}
	if len(roles) != 2 || roles[0] == roles[1] {
		t.Fatalf("roles %v", roles)
	}
	// A password file changed since the copy wrote it: refused.
	if err := os.WriteFile(files[copyIdentityAppSecret].Path, []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := setCopyIdentityPasswords(context.Background(), p, files); err == nil {
		t.Fatal("set a password the copy did not write")
	}
	// Before the move: nothing to set.
	roles = nil
	if err := setCopyIdentityPasswords(context.Background(), p, files[:copyIdentityOwnerSecret]); err != nil || roles != nil {
		t.Fatal(err, roles)
	}
}

// validCopyServiceToken: 64 hex characters and a newline, as identityplace.ServiceToken reads it.
func validCopyServiceToken(content string) bool {
	token, ok := strings.CutSuffix(content, "\n")
	if !ok || len(token) != 64 {
		return false
	}
	for _, c := range token {
		if !strings.ContainsRune("0123456789abcdef", c) {
			return false
		}
	}
	return true
}
