package corepart_test

import (
	"context"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/corepart/coreparttest"
)

func spec(fingerprint, digest string) corepart.Spec {
	return corepart.Spec{Name: corepart.Control, Fingerprint: fingerprint, Digest: digest, IP: "10.9.0.12", Command: corepart.ControlCommand,
		NIC:     map[string]string{"security.acls": "ye-control"},
		Devices: map[string]map[string]string{"youeye-run": {"type": "disk", "source": "tmpfs:", "path": corepart.RunDir}}}
}

// A replacement carries what others added to the old container (an app's doorway, eth0 rules, the update's hold)
// and its identity; a second one waits until the first is committed or restored.
func TestReplaceCarriesWhatOthersAddedAndRefusesASecondReplacement(t *testing.T) {
	ctx := context.Background()
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	incus.AddImage("fp-2")
	incus.AddImage("fp-3")
	parts := incus.Parts()
	if err := parts.Create(ctx, spec("fp-1", "sha256:one")); err != nil {
		t.Fatal(err)
	}
	old := incus.Instances[corepart.Control]
	old.Devices["app-vault-identity-proxy"] = map[string]string{"type": "proxy", "listen": "tcp:10.60.2.1:3002"}
	old.Devices["eth0"]["security.port_isolation"] = "true"
	old.Config[corepart.KeyRequest] = "update-1"
	first := corepart.IdentityOf(old.Config)

	if err := parts.Replace(ctx, spec("fp-2", "sha256:two")); err != nil {
		t.Fatal(err)
	}
	made := incus.Instance(corepart.Control)
	if made.Status != "Running" || made.Config[corepart.KeyImage] != "sha256:two" || made.Devices["app-vault-identity-proxy"] == nil ||
		made.Devices["eth0"]["security.port_isolation"] != "true" || made.Devices["eth0"]["security.acls"] != "ye-control" ||
		made.Config[corepart.KeyRequest] != "update-1" || corepart.IdentityOf(made.Config) != first {
		t.Fatalf("the new container %+v", made)
	}
	if pending, _ := parts.Pending(ctx, corepart.Control); !pending {
		t.Fatal("the old container is not kept")
	}
	// The same replacement again (a lost acknowledgement) is no error; another is refused.
	if err := parts.Replace(ctx, spec("fp-2", "sha256:two")); err != nil {
		t.Fatal(err)
	}
	if err := parts.Replace(ctx, spec("fp-3", "sha256:three")); err == nil || !strings.Contains(err.Error(), "not finished") {
		t.Fatalf("a second replacement = %v", err)
	}
	// Cut short after the rename: Replace makes the new container from what the held one has.
	if err := incus.Do(ctx, "PUT", "/1.0/instances/"+corepart.Control+"/state", map[string]string{"action": "stop"}); err != nil {
		t.Fatal(err)
	}
	if err := incus.Do(ctx, "DELETE", "/1.0/instances/"+corepart.Control, nil); err != nil {
		t.Fatal(err)
	}
	if err := parts.Replace(ctx, spec("fp-2", "sha256:two")); err != nil {
		t.Fatal(err)
	}
	if made := incus.Instance(corepart.Control); made.Devices["app-vault-identity-proxy"] == nil || corepart.IdentityOf(made.Config) != first {
		t.Fatalf("the resumed replacement lost the old one's devices or identity: %+v", made)
	}
	if err := parts.Commit(ctx, corepart.Control); err != nil {
		t.Fatal(err)
	}
	if names := strings.Join(incus.Names(), ","); names != corepart.Control {
		t.Fatalf("after the commit: %s", names)
	}
	if _, kept := incus.Images["fp-1"]; kept {
		t.Fatal("the old image stayed")
	}
	if err := parts.Replace(ctx, spec("fp-3", "sha256:three")); err != nil {
		t.Fatalf("a replacement after the commit = %v", err)
	}
}

// Start at boot is turned off and on, written only when it changes; a container an update holds gets its kept value.
func TestSetAutostart(t *testing.T) {
	ctx := context.Background()
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	parts := incus.Parts()
	if err := parts.Create(ctx, spec("fp-1", "sha256:one")); err != nil {
		t.Fatal(err)
	}
	if err := parts.SetAutostart(ctx, corepart.Control, false); err != nil || incus.Instance(corepart.Control).Config["boot.autostart"] != "false" {
		t.Fatal("autostart not turned off", err)
	}
	if err := parts.SetAutostart(ctx, corepart.Control, true); err != nil || incus.Instance(corepart.Control).Config["boot.autostart"] != "true" {
		t.Fatal("autostart not turned on", err)
	}
	held := incus.Instances[corepart.Control]
	held.Config["user.youeye.core.autostart"] = "true"
	held.Config["boot.autostart"] = "false"
	if err := parts.SetAutostart(ctx, corepart.Control, false); err != nil {
		t.Fatal(err)
	}
	if made := incus.Instance(corepart.Control); made.Config["user.youeye.core.autostart"] != "false" || made.Config["boot.autostart"] != "false" {
		t.Fatalf("held container %+v", made.Config)
	}
	if err := parts.SetAutostart(ctx, "youeye-nothing", false); err == nil {
		t.Fatal("a missing container was not reported")
	}
}

// The new container gets its own static address at once: the old one's NIC is masked while it is held, so its DHCP
// lease is released (kept, dnsmasq gives the new MAC a dynamic address: "not giving name … because the name exists in
// config with address …"). Restore gives the old one its eth0 back, and with it the address.
func TestReplaceReleasesTheOldLeaseAndRestoreGivesTheNICBack(t *testing.T) {
	ctx := context.Background()
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	incus.AddImage("fp-2")
	parts := incus.Parts()
	if err := parts.Create(ctx, spec("fp-1", "sha256:one")); err != nil {
		t.Fatal(err)
	}
	if got := incus.Instance(corepart.Control).Address; got != "10.9.0.12" {
		t.Fatalf("first container's address %q", got)
	}
	incus.Instances[corepart.Control].Devices["eth0"]["security.port_isolation"] = "true"
	if err := parts.Replace(ctx, spec("fp-2", "sha256:two")); err != nil {
		t.Fatal(err)
	}
	if got := incus.Instance(corepart.Control).Address; got != "10.9.0.12" {
		t.Fatalf("the new container got %q, not its static address", got)
	}
	held := incus.Instance(corepart.Control + corepart.PreviousSuffix)
	if held.Devices["eth0"]["type"] != "none" || held.Config["volatile.eth0.hwaddr"] != "" || held.Config["boot.autostart"] != "false" {
		t.Fatalf("the held container keeps a NIC or autostart: %+v", held)
	}
	if err := parts.Restore(ctx, corepart.Control, true); err != nil {
		t.Fatal(err)
	}
	back := incus.Instance(corepart.Control)
	if back.Config[corepart.KeyImage] != "sha256:one" || back.Address != "10.9.0.12" || back.Devices["eth0"]["type"] != "nic" ||
		back.Devices["eth0"]["ipv4.address"] != "10.9.0.12" || back.Devices["eth0"]["security.port_isolation"] != "true" ||
		back.Devices["eth0"]["security.acls"] != "ye-control" || back.Config["boot.autostart"] != "true" {
		t.Fatalf("restored %+v", back)
	}
	for key := range back.Config {
		if strings.HasPrefix(key, "user.youeye.core.eth0") || strings.HasPrefix(key, "user.youeye.core.ipv4") {
			t.Fatalf("restored container keeps %s", key)
		}
	}
	if names := strings.Join(incus.Names(), ","); names != corepart.Control {
		t.Fatalf("after the restore: %s", names)
	}
}

// A container held before the NIC was masked (only its address kept aside) still gets the address back.
func TestRestoreGivesBackAnAddressHeldTheEarlierWay(t *testing.T) {
	ctx := context.Background()
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	parts := incus.Parts()
	if err := parts.CreateStopped(ctx, spec("fp-1", "sha256:one")); err != nil {
		t.Fatal(err)
	}
	i := incus.Instances[corepart.Control]
	delete(i.Devices["eth0"], "ipv4.address")
	i.Config["user.youeye.core.ipv4"] = "10.9.0.12"
	if err := parts.Restore(ctx, corepart.Control, true); err != nil {
		t.Fatal(err)
	}
	if back := incus.Instance(corepart.Control); back.Address != "10.9.0.12" || back.Config["user.youeye.core.ipv4"] != "" {
		t.Fatalf("restored %+v", back)
	}
}

// A replacement cut short after the rename, with the previous held the earlier way (only its address kept aside, its
// NIC and so its DHCP lease still there), is resumed by holding it again: the new container gets its static address.
func TestReplaceResumedHoldsAnEarlierHeldPreviousAgain(t *testing.T) {
	ctx := context.Background()
	incus := coreparttest.New()
	incus.AddImage("fp-1")
	incus.AddImage("fp-2")
	parts := incus.Parts()
	if err := parts.Create(ctx, spec("fp-1", "sha256:one")); err != nil {
		t.Fatal(err)
	}
	if err := parts.Stop(ctx, corepart.Control); err != nil {
		t.Fatal(err)
	}
	i := incus.Instances[corepart.Control]
	delete(i.Devices["eth0"], "ipv4.address")
	i.Config["user.youeye.core.ipv4"] = "10.9.0.12"
	if err := parts.API.Do(ctx, "POST", "/1.0/instances/"+corepart.Control, map[string]string{"name": corepart.Control + corepart.PreviousSuffix}); err != nil {
		t.Fatal(err)
	}
	if err := parts.Replace(ctx, spec("fp-2", "sha256:two")); err != nil {
		t.Fatal(err)
	}
	if got := incus.Instance(corepart.Control).Address; got != "10.9.0.12" {
		t.Fatalf("the resumed container got %q, not its static address", got)
	}
	if held := incus.Instance(corepart.Control + corepart.PreviousSuffix); held.Devices["eth0"]["type"] != "none" {
		t.Fatalf("the earlier-held previous keeps its NIC: %+v", held.Devices["eth0"])
	}
	if err := parts.Restore(ctx, corepart.Control, true); err != nil {
		t.Fatal(err)
	}
	if back := incus.Instance(corepart.Control); back.Address != "10.9.0.12" || back.Config[corepart.KeyImage] != "sha256:one" {
		t.Fatalf("restored %+v", back)
	}
}
