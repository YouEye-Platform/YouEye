package boxca

import (
	"crypto/x509"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestEnsureCreatesAndReusesRoot(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "tls")
	now := time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC)
	first, err := Ensure(dir, now)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Cert.IsCA || first.Cert.NotAfter.Sub(now) < 9*365*24*time.Hour {
		t.Fatalf("root is not a long-lived CA: %+v", first.Cert.NotAfter)
	}
	for _, name := range []string{"root.crt", "root.key"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("%s mode = %v, %v", name, info.Mode(), err)
		}
	}
	second, err := Ensure(dir, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !second.Cert.Equal(first.Cert) {
		t.Fatal("Ensure replaced a usable root")
	}
}

func TestEnsureReplacesBrokenRoot(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "root.crt"), []byte("junk"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := Ensure(dir, time.Now())
	if err != nil || root == nil {
		t.Fatalf("Ensure = %v", err)
	}
}

func TestLeafChainsToRoot(t *testing.T) {
	now := time.Now()
	root, err := Ensure(t.TempDir(), now)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := root.Leaf([]string{"youeye.local", "192.168.1.24"}, now)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(root.Cert)
	for _, name := range []string{"youeye.local", "192.168.1.24"} {
		if _, err := leaf.Leaf.Verify(x509.VerifyOptions{DNSName: name, Roots: pool, CurrentTime: now}); err != nil {
			t.Fatalf("leaf does not verify for %s: %v", name, err)
		}
	}
	if leaf.Leaf.NotAfter.Sub(now) > LeafLifetime+time.Minute {
		t.Fatal("leaf lives too long")
	}
	if _, err := root.Leaf(nil, now); err == nil {
		t.Fatal("leaf without hosts accepted")
	}
}

func TestPlaceForCaddyOnlyWhenCaddyHasNoRoot(t *testing.T) {
	state := filepath.Join(t.TempDir(), "tls")
	caddy := t.TempDir()
	now := time.Now()
	placed, err := PlaceForCaddy(state, caddy, now)
	if err != nil || !placed {
		t.Fatalf("PlaceForCaddy = %v, %v", placed, err)
	}
	root, _ := Load(state)
	copied, err := Load(filepath.Join(caddy, CaddyAuthorityDir))
	if err != nil || !copied.Cert.Equal(root.Cert) {
		t.Fatalf("Caddy got a different root: %v", err)
	}
	if info, _ := os.Stat(filepath.Join(caddy, CaddyAuthorityDir, "root.key")); info.Mode().Perm() != 0600 {
		t.Fatalf("Caddy root key mode %v", info.Mode())
	}
	// A Caddy root that exists already (Caddy signed with it) stays.
	if err := os.WriteFile(filepath.Join(caddy, CaddyAuthorityDir, "root.crt"), []byte("caddy's own"), 0644); err != nil {
		t.Fatal(err)
	}
	placed, err = PlaceForCaddy(state, caddy, now)
	if err != nil || placed {
		t.Fatalf("existing Caddy root replaced: %v, %v", placed, err)
	}
}

// caddyWithRoot gives a Caddy data directory a root of its own (as Caddy, or a
// core restore, would have left it), made at made.
func caddyWithRoot(t *testing.T, made time.Time) (string, *Root) {
	t.Helper()
	caddyData := t.TempDir()
	root, err := Ensure(filepath.Join(caddyData, CaddyAuthorityDir), made)
	if err != nil {
		t.Fatal(err)
	}
	return caddyData, root
}

func TestFollowCaddyReplacesDifferingMissingAndExpiredState(t *testing.T) {
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	caddyData, caddyRoot := caddyWithRoot(t, now.Add(-365*24*time.Hour))
	for name, prepare := range map[string]func(state string){
		"differing": func(state string) {
			if _, err := Ensure(state, now); err != nil {
				t.Fatal(err)
			}
		},
		"missing": func(string) {},
		"expired": func(state string) {
			// A root made more than its lifetime ago.
			if _, err := Ensure(state, now.Add(-RootLifetime-48*time.Hour)); err != nil {
				t.Fatal(err)
			}
		},
		"broken": func(state string) {
			if err := os.MkdirAll(state, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(state, "root.crt"), []byte("junk"), 0600); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			state := filepath.Join(t.TempDir(), "tls")
			prepare(state)
			changed, err := FollowCaddy(state, caddyData, now)
			if err != nil || !changed {
				t.Fatalf("FollowCaddy = %v, %v", changed, err)
			}
			got, err := Load(state)
			if err != nil || !got.Cert.Equal(caddyRoot.Cert) {
				t.Fatalf("State's root is not Caddy's: %v", err)
			}
			for _, file := range []string{"root.crt", "root.key"} {
				info, err := os.Stat(filepath.Join(state, file))
				if err != nil || info.Mode().Perm() != 0600 {
					t.Fatalf("%s mode = %v, %v", file, info.Mode(), err)
				}
			}
			if Fingerprint(got.Cert) != Fingerprint(caddyRoot.Cert) {
				t.Fatal("fingerprints differ")
			}
			// Once equal, nothing changes.
			if changed, err := FollowCaddy(state, caddyData, now); err != nil || changed {
				t.Fatalf("second FollowCaddy = %v, %v", changed, err)
			}
		})
	}
}

func TestFollowCaddyLeavesStateWithoutAUsableCaddyRoot(t *testing.T) {
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	state := filepath.Join(t.TempDir(), "tls")
	own, err := Ensure(state, now)
	if err != nil {
		t.Fatal(err)
	}
	// No Caddy root yet (first boot): nothing to follow.
	if changed, err := FollowCaddy(state, t.TempDir(), now); err != nil || changed {
		t.Fatalf("no Caddy root: %v, %v", changed, err)
	}
	// An expired Caddy root is not copied.
	expiredCaddy, _ := caddyWithRoot(t, now.Add(-RootLifetime-48*time.Hour))
	if changed, err := FollowCaddy(state, expiredCaddy, now); err != nil || changed {
		t.Fatalf("expired Caddy root: %v, %v", changed, err)
	}
	if got, _ := Load(state); !got.Cert.Equal(own.Cert) {
		t.Fatal("State's root changed")
	}
}

func TestEnsureNeverMakesARootWhileCaddyHasOne(t *testing.T) {
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	caddyData, caddyRoot := caddyWithRoot(t, now.Add(-24*time.Hour))
	state := filepath.Join(t.TempDir(), "tls")
	root, err := EnsureFollowing(state, caddyData, now)
	if err != nil || !root.Cert.Equal(caddyRoot.Cert) {
		t.Fatalf("EnsureFollowing made its own root: %v", err)
	}
	// A differing State root is replaced by Caddy's too.
	other := filepath.Join(t.TempDir(), "tls")
	if _, err := Ensure(other, now); err != nil {
		t.Fatal(err)
	}
	root, err = EnsureFollowing(other, caddyData, now)
	if err != nil || !root.Cert.Equal(caddyRoot.Cert) {
		t.Fatalf("EnsureFollowing kept State's own root: %v", err)
	}
	// PlaceForCaddy still leaves Caddy's root alone.
	if placed, err := PlaceForCaddy(other, caddyData, now); err != nil || placed {
		t.Fatalf("PlaceForCaddy = %v, %v", placed, err)
	}
}
