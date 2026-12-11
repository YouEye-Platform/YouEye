package container

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

func TestTurnOffUISignInKeepsTheDashboardRunning(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".env")
	env := "# YouEye UI Environment - configured by Control Panel\nIDENTITY_URL=https://id.box.test\nIDENTITY_CLIENT_ID=youeye-ui\n" +
		"IDENTITY_CLIENT_SECRET=s3cret\nJWT_SECRET=0123456789abcdef0123456789abcdef\nDATABASE_URL=postgres://youeye:pw@10.0.0.10:5432/youeye_ui\nPORT=3000\n"
	if err := os.WriteFile(path, []byte(env), 0o600); err != nil {
		t.Fatal(err)
	}
	var calls []UIOptions
	if err := turnOffUISignIn(context.Background(), path, func(_ context.Context, opts UIOptions) error {
		calls = append(calls, opts)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || calls[0] != (UIOptions{Start: true, Restart: true}) {
		t.Fatalf("youeye-ui must be restarted and left running, got %+v", calls)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	got := corepart.ParseEnv(raw)
	for _, name := range []string{"IDENTITY_CLIENT_ID", "IDENTITY_CLIENT_SECRET"} {
		if _, ok := got.Get(name); ok {
			t.Fatalf("%s kept:\n%s", name, raw)
		}
	}
	for name, want := range map[string]string{"DATABASE_URL": "postgres://youeye:pw@10.0.0.10:5432/youeye_ui", "JWT_SECRET": "0123456789abcdef0123456789abcdef", "IDENTITY_URL": "https://id.box.test", "PORT": "3000"} {
		if value, _ := got.Get(name); value != want {
			t.Fatalf("%s = %q, want %q:\n%s", name, value, want, raw)
		}
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("env file mode: %v %v", info, err)
	}
	if strings.Contains(string(raw), "s3cret") {
		t.Fatal("the client secret is still in the file")
	}
}

func TestTurnOffUISignInWithoutAnEnvFileStillLeavesItRunning(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".env")
	var calls []UIOptions
	if err := turnOffUISignIn(context.Background(), path, func(_ context.Context, opts UIOptions) error {
		calls = append(calls, opts)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || !calls[0].Start {
		t.Fatalf("got %+v", calls)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("no env file must be made: %v", err)
	}
}
