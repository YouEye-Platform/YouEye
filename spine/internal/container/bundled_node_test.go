package container

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseNodeRuntimeManifest(t *testing.T) {
	sum := strings.Repeat("ab", 32)
	manifest, err := parseNodeRuntimeManifest([]byte(`{"schema": "youeye.node-runtime.v1", "version": "24.22.3", "binarySHA256": "` + sum + `"}`))
	if err != nil || manifest.BinarySHA256 != sum || manifest.Version != "24.22.3" {
		t.Fatalf("parseNodeRuntimeManifest = %+v, %v", manifest, err)
	}
	for _, bad := range []string{
		`{"schema": "youeye.node-runtime.v2", "binarySHA256": "` + sum + `"}`,
		`{"schema": "youeye.node-runtime.v1", "binarySHA256": "abc"}`,
		`{"schema": "youeye.node-runtime.v1"}`,
		`not json`,
	} {
		if _, err := parseNodeRuntimeManifest([]byte(bad)); err == nil {
			t.Errorf("parseNodeRuntimeManifest(%s) accepted it", bad)
		}
	}
}

// writeBundledNode writes a fake runtime (a shell script that prints a version) into appDir/.youeye-runtime/node.
func writeBundledNode(t *testing.T) (appDir, sum string) {
	t.Helper()
	appDir = t.TempDir()
	runtime := filepath.Join(appDir, ".youeye-runtime")
	if err := os.MkdirAll(runtime, 0755); err != nil {
		t.Fatal(err)
	}
	body := []byte("#!/bin/sh\necho v24.22.3\n")
	if err := os.WriteFile(filepath.Join(runtime, "node"), body, 0755); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(body)
	return appDir, hex.EncodeToString(digest[:])
}

func TestBundledNodeScriptCopiesCheckedRuntime(t *testing.T) {
	appDir, sum := writeBundledNode(t)
	target := filepath.Join(t.TempDir(), "node")
	out, err := exec.Command("sh", "-c", bundledNodeScript, "bundled-node", appDir, sum, target).CombinedOutput()
	if err != nil {
		t.Fatalf("bundledNodeScript: %v: %s", err, out)
	}
	if strings.TrimSpace(string(out)) != "v24.22.3" {
		t.Fatalf("output = %q, want the copied runtime's version", out)
	}
	info, err := os.Stat(target)
	if err != nil || info.Mode().Perm() != 0755 {
		t.Fatalf("target = %v, %v; want an executable copy", info, err)
	}
	if leftovers, _ := filepath.Glob(filepath.Join(filepath.Dir(target), ".node.youeye-new")); len(leftovers) != 0 {
		t.Fatalf("temporary copy left behind: %v", leftovers)
	}
}

func TestBundledNodeScriptRefusesOtherBytes(t *testing.T) {
	appDir, _ := writeBundledNode(t)
	dir := t.TempDir()
	target := filepath.Join(dir, "node")
	if err := os.WriteFile(target, []byte("old node"), 0755); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("sh", "-c", bundledNodeScript, "bundled-node", appDir, strings.Repeat("0", 64), target).CombinedOutput()
	if err == nil || !strings.Contains(string(out), "its manifest says") {
		t.Fatalf("bundledNodeScript(wrong sha) = %v: %s; want a refusal", err, out)
	}
	if data, _ := os.ReadFile(target); string(data) != "old node" {
		t.Fatalf("a refused runtime replaced the target: %q", data)
	}
	if _, err := os.Stat(filepath.Join(dir, ".node.youeye-new")); !os.IsNotExist(err) {
		t.Fatalf("temporary copy left behind: %v", err)
	}
}

func TestControlPrerequisitesInstallNoNodeSource(t *testing.T) {
	source, err := os.ReadFile("control.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, retired := range []string{"deb.nodesource.com", "setup_22.x", `"apt-get", "install", "-y", "nodejs"`} {
		if strings.Contains(string(source), retired) {
			t.Fatalf("control.go still installs Node from NodeSource: %s", retired)
		}
	}
}
