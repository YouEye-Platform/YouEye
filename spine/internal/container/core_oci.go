package container

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/ociimage"
	"github.com/youeye-platform/YouEye/spine/internal/progress"
	"github.com/youeye-platform/YouEye/spine/internal/releases"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// Host copies of the core parts' secrets (Data). The Control Panel reads some of them directly.
const (
	DeploySecretPath = "/var/lib/youeye/control/.deploy_secret"
	BridgeTokenPath  = "/var/lib/youeye/control/.bridge_token"
	CLITokenPath     = "/var/lib/youeye/config/cli-token"
	ControlSSOPath   = "/var/lib/youeye/control/.sso_env"
	UIEnvHostPath    = "/var/lib/youeye/ui/.env"
	incusClientDir   = "/var/lib/youeye/incus-client"
)

// coreImageFile is where a selected core file is kept for loading (the System update's blob store).
func coreImageFile(sha256 string) string {
	return filepath.Join("/var/lib/youeye/cache/core-update/blobs", sha256)
}

// installedCoreSelection is the release the box runs: the committed System update's (its receipt and its retained
// document), or, before the first deployment recorded one, the installer's accepted selection. found is false on a
// box with neither (a development deploy).
func installedCoreSelection() (raw []byte, release releasecache.CoreRelease, digest string, installed, found bool, err error) {
	m := systemupdate.CoreManager{Root: systemupdate.CoreStatePath}
	receipt, err := m.ReadReceipt()
	if err == nil {
		selection, _, err := m.Selection(receipt.ManifestSHA256)
		if err != nil {
			return nil, release, "", true, false, fmt.Errorf("the installed release's document: %w", err)
		}
		return selection.Raw, receipt.Release, receipt.ManifestSHA256, true, true, nil
	}
	if !os.IsNotExist(err) {
		return nil, release, "", false, false, fmt.Errorf("the installed release record cannot be read: %w", err)
	}
	accepted, digest, err := optionalCoreSelection(systemupdate.CoreBootstrapPath)
	if err != nil || accepted == nil {
		return nil, release, "", false, false, err
	}
	selection, err := systemupdate.ReadCoreBootstrapSelection(systemupdate.CoreBootstrapPath)
	if err != nil {
		return nil, release, "", false, false, err
	}
	if _, actual, err := releasecache.ParseCoreRelease(selection.Raw); err != nil || actual != digest {
		return nil, release, "", false, false, fmt.Errorf("selected core changed while it was read")
	}
	return selection.Raw, *accepted, digest, false, true, nil
}

// LoadSelectedCoreImage loads the installed release's file of role (cp, ui) into Incus: it downloads it unless the
// blob store holds it, checks it against the release, and loads it with the image the file carries (its sha256 is
// the release's, so the manifest digest it names is the one to expect). An image Incus has is reused. After a
// System update that is the updated release, never the one the box was installed with.
func LoadSelectedCoreImage(ctx context.Context, role string) (corepart.Image, releasecache.CoreMember, error) {
	_, release, _, _, found, err := installedCoreSelection()
	if err != nil {
		return corepart.Image{}, releasecache.CoreMember{}, err
	}
	if !found {
		return corepart.Image{}, releasecache.CoreMember{}, fmt.Errorf("no System release is selected")
	}
	member, ok := release.Member(role)
	if !ok {
		return corepart.Image{}, member, fmt.Errorf("the installed System release has no %s member", role)
	}
	path := coreImageFile(member.Artifact.SHA256)
	if releases.VerifyArtifactFile(path, member.Artifact) != nil {
		location, err := systemupdate.CoreBlobURL(release, member.Artifact)
		if err != nil {
			return corepart.Image{}, member, fmt.Errorf("locate the installed %s: %w", role, err)
		}
		if err := downloadCoreFile(ctx, location, path, member.Artifact); err != nil {
			return corepart.Image{}, member, err
		}
	}
	image, _, err := LoadCoreImageFile(ctx, path)
	if err == nil {
		err = corepart.SaveArtifactDigest(member.Artifact.SHA256, image.Digest)
	}
	return image, member, err
}

// LoadCoreImageFile loads a checked core file.
func LoadCoreImageFile(ctx context.Context, path string) (corepart.Image, releasecache.CoreMember, error) {
	digest, err := ociimage.ManifestDigest(path)
	if err != nil {
		return corepart.Image{}, releasecache.CoreMember{}, fmt.Errorf("%s is not an OCI image archive (this release needs a reinstall from its own installer): %w", filepath.Base(path), err)
	}
	result, err := ociimage.NewLoader().Load(ctx, path, digest)
	if err != nil {
		return corepart.Image{}, releasecache.CoreMember{}, fmt.Errorf("load %s: %w", filepath.Base(path), err)
	}
	// Which image each core part starts from, in the journal: after a System update every part names the new one.
	// On stderr, as a command's stdout may be the JSON its caller reads.
	how := "imported"
	if result.Reused {
		how = "already in Incus"
	}
	logging.Notef("core-image", "", "image %s (%s): %s", result.Digest, result.Fingerprint, how)
	return corepart.Image{Fingerprint: result.Fingerprint, Digest: result.Digest}, releasecache.CoreMember{}, nil
}

func downloadCoreFile(ctx context.Context, location, path string, blob releasecache.CoreBlob) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	util.LogSubStep(fmt.Sprintf("Downloading %s", location))
	client := releases.NewIPv4Client(20 * time.Minute)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, location, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("download %s: %w", location, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("download %s: HTTP %d", location, resp.StatusCode)
	}
	part := path + ".part"
	f, err := os.OpenFile(part, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(f, io.LimitReader(resp.Body, blob.SizeBytes+1))
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		os.Remove(part)
		return fmt.Errorf("save %s: %v %v", location, copyErr, closeErr)
	}
	if err := releases.VerifyArtifactFile(part, blob); err != nil {
		os.Remove(part)
		return fmt.Errorf("verify %s: %w", location, err)
	}
	return os.Rename(part, path)
}

// readOrMake returns a host secret file's value, making it with make when it is missing or not valid.
func readOrMake(path string, valid func(string) bool, make func() string) (string, error) {
	if raw, err := os.ReadFile(path); err == nil {
		if value := strings.TrimSpace(string(raw)); valid(value) {
			return value, nil
		}
	} else if !os.IsNotExist(err) {
		return "", err
	}
	value := make()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	if _, err := corepart.WriteFile(path, []byte(value)); err != nil {
		return "", err
	}
	return value, nil
}

func validToken(value string) bool {
	return len(value) == 64 && strings.Trim(value, "0123456789abcdef") == ""
}

func validSecret(value string) bool {
	return len(value) >= 32 && len(value) <= 256 && !strings.ContainsAny(value, "'\"\r\n \t")
}

// BridgeToken is the dashboard bridge token (made once, kept on Data).
func BridgeToken() (string, error) {
	return readOrMake(BridgeTokenPath, validToken, util.GenerateBridgeToken)
}

// CLIToken is the CLI's token (made once, kept on Data).
func CLIToken() (string, error) {
	return readOrMake(CLITokenPath, validToken, util.GenerateBridgeToken)
}

// DeploySecret is the secret Spine's deployment calls carry (made once, kept on Data).
func DeploySecret() (string, error) {
	return readOrMake(DeploySecretPath, validSecret, util.GenerateJWTSecret)
}

// WriteControlFolder writes the Control Panel's own folder: its env file, its tokens, the Incus client
// certificate, the selected release and its component marker. Kept values (the session secret, the tokens) stay.
// changed says whether a running Control Panel must restart to read it.
func WriteControlFolder(cfg *config.Config) (bool, error) {
	changed, err := writeControlFiles(cfg)
	if err != nil {
		return false, err
	}
	c, err := writeCoreSelection()
	return changed || c, err
}

// writeControlFiles is WriteControlFolder without the release files (a System update writes its own).
func writeControlFiles(cfg *config.Config) (bool, error) {
	etc := corepart.ControlEtc()
	if err := os.MkdirAll(etc, 0o700); err != nil {
		return false, err
	}
	changed := false
	note := func(c bool, err error) error {
		changed = changed || c
		return err
	}
	crt, key, err := setupIncusHTTPS()
	if err != nil {
		return false, err
	}
	if err := note(copyFile(crt, filepath.Join(etc, "incus-client.crt"))); err != nil {
		return false, err
	}
	if err := note(copyFile(key, filepath.Join(etc, "incus-client.key"))); err != nil {
		return false, err
	}
	bridge, err := BridgeToken()
	if err != nil {
		return false, err
	}
	if err := note(corepart.WriteFile(filepath.Join(etc, "ui-bridge-token"), []byte(bridge))); err != nil {
		return false, err
	}
	cli, err := CLIToken()
	if err != nil {
		return false, err
	}
	if err := note(corepart.WriteFile(filepath.Join(etc, "cli-token"), []byte(cli))); err != nil {
		return false, err
	}
	deploySecret, err := DeploySecret()
	if err != nil {
		return false, err
	}
	envPath := filepath.Join(etc, "control.env")
	env, err := corepart.ReadEnv(envPath)
	if err != nil {
		return false, err
	}
	jwt, _ := env.Get("JWT_SECRET")
	if !validSecret(jwt) {
		jwt = util.GenerateJWTSecret()
	}
	env = corepart.Env{
		{"NODE_ENV", "production"},
		{"PORT", fmt.Sprint(cfg.Deployment.ControlPanel.Port)},
		{"HOSTNAME", "0.0.0.0"},
		{"JWT_SECRET", jwt},
		{"HOST_IP", util.GetPrimaryIP()},
		{"TEST_ADMIN_SECRET", deploySecret},
		{"SECURE_COOKIES", "true"},
		{"INCUS_HTTPS_URL", incusGatewayIP() + ":8443"},
		{"INCUS_CLIENT_CERT", "/etc/youeye/incus-client.crt"},
		{"INCUS_CLIENT_KEY", "/etc/youeye/incus-client.key"},
		{"SPINE_SOCKET", corepart.SpineSocket},
		{"TZ", hostTimezone()},
	}
	if err := note(corepart.WriteEnv(envPath, env)); err != nil {
		return false, err
	}
	if raw, err := os.ReadFile(ControlSSOPath); err == nil {
		if err := note(corepart.WriteEnv(filepath.Join(etc, "sso.env"), corepart.ParseEnv(raw))); err != nil {
			return false, err
		}
	}
	return changed, nil
}

// SetControlHostIP rewrites HOST_IP in the Control Panel's env file; changed says whether it moved.
func SetControlHostIP(ip string) (bool, error) {
	path := filepath.Join(corepart.ControlEtc(), "control.env")
	env, err := corepart.ReadEnv(path)
	if err != nil {
		return false, err
	}
	if current, _ := env.Get("HOST_IP"); current == ip {
		return false, nil
	}
	return corepart.WriteEnv(path, env.Set("HOST_IP", ip))
}

// ControlHostIP is HOST_IP in the Control Panel's env file.
func ControlHostIP() (string, error) {
	env, err := corepart.ReadEnv(filepath.Join(corepart.ControlEtc(), "control.env"))
	if err != nil {
		return "", err
	}
	ip, _ := env.Get("HOST_IP")
	return ip, nil
}

func hostTimezone() string {
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		if _, zone, ok := strings.Cut(target, "zoneinfo/"); ok && zone != "" {
			return zone
		}
	}
	if raw, err := os.ReadFile("/etc/timezone"); err == nil && strings.TrimSpace(string(raw)) != "" {
		return strings.TrimSpace(string(raw))
	}
	return "UTC"
}

func copyFile(from, to string) (bool, error) {
	raw, err := os.ReadFile(from)
	if err != nil {
		return false, err
	}
	return corepart.WriteFile(to, raw)
}

// writeCoreSelection writes the installed release's document into the Control Panel's selection folder and the
// matching component markers into the Control Panel's and the dashboard's folders: what a fresh install hands over.
// On a box a System update has changed, they are the update's (it writes its own, with its request): a file that is
// there stays, and only a missing one is written again.
func writeCoreSelection() (bool, error) {
	raw, release, digest, installed, found, err := installedCoreSelection()
	if err != nil || !found {
		return false, err
	}
	keep := func(path string) bool {
		if !installed {
			return false
		}
		_, err := os.Lstat(path)
		return err == nil
	}
	changed := false
	selectionPath := filepath.Join(corepart.ControlSelection(), "core-release.json")
	if !keep(selectionPath) {
		if changed, err = corepart.WriteFile(selectionPath, raw); err != nil {
			return false, err
		}
	}
	for role, folder := range map[string]string{"cp": corepart.ControlEtc(), "ui": corepart.UIEtc()} {
		member, ok := release.Member(role)
		if !ok {
			return false, fmt.Errorf("selected core has no %s member", role)
		}
		if keep(filepath.Join(folder, "core-component.json")) {
			continue
		}
		c, err := WriteComponentMarker(folder, role, "install-"+digest, digest, member.Artifact.SHA256)
		if err != nil {
			return false, err
		}
		changed = changed || c
	}
	return changed, nil
}

// WriteComponentMarker writes core-component.json (and the dashboard's core-artifact-sha256) into a part's folder.
func WriteComponentMarker(folder, role, request, manifest, artifact string) (bool, error) {
	marker, err := json.Marshal(map[string]string{"schema": "youeye.core-component.v1", "role": role, "requestId": request, "manifestSHA256": manifest, "artifactSHA256": artifact})
	if err != nil {
		return false, err
	}
	changed, err := corepart.WriteFile(filepath.Join(folder, "core-component.json"), marker)
	if err != nil || role != "ui" {
		return changed, err
	}
	c, err := corepart.WriteFile(filepath.Join(folder, "core-artifact-sha256"), []byte(artifact+"\n"))
	return changed || c, err
}

// ensureCorePart makes spec's container, starts it when it is the same image, or replaces it with the new one
// (kept until commit is called). restart restarts a running container of the same image (its folder changed).
func ensureCorePart(ctx context.Context, parts corepart.Parts, spec corepart.Spec, restart, start bool) (replaced bool, err error) {
	if err := corepart.EnsureFolders(spec); err != nil {
		return false, err
	}
	// A part a developer tried another image of (youeye core try) is made from the release again: a pending try
	// gives the release's container back first; a kept one is replaced below like any other image.
	if _, _, err := parts.UndoTry(ctx, spec.Name); err != nil {
		return false, err
	}
	if pending, err := parts.Pending(ctx, spec.Name); err != nil {
		return false, err
	} else if pending {
		// A deploy cut short during a replacement: finish it (Replace resumes it, or refuses another).
		return true, parts.Replace(ctx, spec)
	}
	instance, found, err := parts.Inspect(ctx, spec.Name)
	if err != nil {
		return false, err
	}
	switch {
	case !found && !start:
		return false, parts.CreateStopped(ctx, spec)
	case !found:
		return false, parts.Create(ctx, spec)
	case instance.Config[corepart.KeyImage] == spec.Digest:
		if !start {
			return false, nil
		}
		if restart && instance.Running() {
			return false, parts.Restart(ctx, spec.Name)
		}
		return false, parts.Start(ctx, spec.Name)
	default:
		return true, parts.Replace(ctx, spec)
	}
}

// ControlPartSpec writes the Control Panel's folder (not the release files: the System update writes those) and
// returns youeye-control from image. A System update calls it for the part it replaces.
func ControlPartSpec(cfg *config.Config, image corepart.Image) (corepart.Spec, error) {
	if _, err := writeControlFiles(cfg); err != nil {
		return corepart.Spec{}, err
	}
	if err := os.MkdirAll(corepart.ReleaseCache, 0o700); err != nil {
		return corepart.Spec{}, err
	}
	if err := os.MkdirAll(filepath.Dir(cfg.API.SocketPath), 0o755); err != nil {
		return corepart.Spec{}, err
	}
	ip, err := incus.GetSystemContainerIP(corepart.Control)
	if err != nil {
		return corepart.Spec{}, err
	}
	spec := corepart.ControlSpec(image, ip, cfg.API.SocketPath, cfg.Deployment.ControlPanel.Port)
	return spec, corepart.EnsureFolders(spec)
}

// UIPartSpec writes the dashboard's folder (not the release files) and returns youeye-ui from image.
func UIPartSpec(image corepart.Image) (corepart.Spec, error) {
	if _, err := writeUIFiles(); err != nil {
		return corepart.Spec{}, err
	}
	ip, err := incus.GetSystemContainerIP(corepart.UI)
	if err != nil {
		return corepart.Spec{}, err
	}
	spec := corepart.UISpec(image, ip)
	return spec, corepart.EnsureFolders(spec)
}

// DeployControlPanel makes youeye-control from the selected release's Control Panel image, with its folder written
// first, and waits for it to answer.
func DeployControlPanel(cfg *config.Config) error {
	fmt.Println("=== Deploying Control Panel ===")
	if _, err := exec.LookPath("incus"); err != nil {
		return fmt.Errorf("Incus not found. Run 'spine install incus' first")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	port := cfg.Deployment.ControlPanel.Port
	progress.Report("server_interface", "Loading the Control Panel", 50)
	image, _, err := LoadSelectedCoreImage(ctx, "cp")
	if err != nil {
		return err
	}
	changed, err := WriteControlFolder(cfg)
	if err != nil {
		return fmt.Errorf("write the Control Panel's folder: %w", err)
	}
	if err := os.MkdirAll(corepart.ReleaseCache, 0o700); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(cfg.API.SocketPath), 0o755); err != nil {
		return err
	}
	ip, err := incus.GetSystemContainerIP(corepart.Control)
	if err != nil {
		return err
	}
	parts := corepart.Native()
	spec := corepart.ControlSpec(image, ip, cfg.API.SocketPath, port)
	progress.Report("server_interface", "Starting the Control Panel", 56)
	replaced, err := ensureCorePart(ctx, parts, spec, changed, true)
	if err != nil {
		return err
	}
	if err := waitForControlPanel(port, 3*time.Minute); err != nil {
		if replaced {
			_ = parts.Restore(ctx, corepart.Control, true)
		}
		return err
	}
	if replaced {
		if err := parts.Commit(ctx, corepart.Control); err != nil {
			return err
		}
	}
	recordControlProvenance(cfg, corepart.Control, corepart.AppDir)
	util.LogSuccess(fmt.Sprintf("Control Panel %s is running", GetInstalledVersion(corepart.Control, corepart.AppDir)))
	return nil
}

// RestartControlPanel restarts youeye-control (its folder changed) and waits for it to answer.
func RestartControlPanel(ctx context.Context, port int) error {
	if err := corepart.Native().Restart(ctx, corepart.Control); err != nil {
		return err
	}
	return waitForControlPanel(port, time.Minute)
}

// WaitForControlPanel waits until the Control Panel answers its sign-in page on its localhost port, at most limit.
func WaitForControlPanel(port int, limit time.Duration) error {
	return waitForControlPanel(port, limit)
}

// WaitForUI waits until the dashboard answers /api/health on its address, at most limit; the error ends with the end
// of its log.
func WaitForUI(ctx context.Context, port int, limit time.Duration) error {
	ip, err := incus.GetSystemContainerIP(corepart.UI)
	if err != nil {
		return err
	}
	url := fmt.Sprintf("http://%s:%d/api/health", ip, port)
	util.LogSubStep(fmt.Sprintf("Waiting for %s ...", url))
	client := &http.Client{Timeout: 5 * time.Second}
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		if resp, err := client.Get(url); err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("the dashboard did not answer within %s; its log ends: %s", limit, consoleTail(corepart.UI))
}

func consoleTail(name string) string {
	log, _ := exec.Command("incus", "console", name, "--show-log").CombinedOutput()
	text := strings.TrimSpace(string(log))
	if len(text) > 4096 {
		text = text[len(text)-4096:]
	}
	return text
}

// waitForControlPanel waits for the Control Panel's sign-in page on its localhost port.
func waitForControlPanel(port int, limit time.Duration) error {
	util.LogSubStep(fmt.Sprintf("Waiting for http://127.0.0.1:%d/login ...", port))
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		out, err := exec.Command("curl", "-s", "-o", "/dev/null", "-m", "5", "-w", "%{http_code}",
			fmt.Sprintf("http://127.0.0.1:%d/login", port)).Output()
		if err == nil && (string(out) == "200" || string(out) == "308") {
			return nil
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("the Control Panel did not answer within %s; its log ends: %s", limit, consoleTail(corepart.Control))
}

// UIOptions are what EnsureUI does.
type UIOptions struct {
	// Start false makes the container stopped (its database and env file come later).
	Start bool
	// Restart restarts a running dashboard of the same image (its folder changed).
	Restart bool
}

// EnsureUI makes youeye-ui from the selected release's dashboard image: its folder's marker and bridge token
// first; the env file is the Control Panel's (fresh install) or Spine's (sign-in settings).
func EnsureUI(ctx context.Context, opts UIOptions) error {
	image, _, err := LoadSelectedCoreImage(ctx, "ui")
	if err != nil {
		return err
	}
	changed, err := writeUIFiles()
	if err != nil {
		return err
	}
	if c, err := writeCoreSelection(); err != nil {
		return err
	} else if c {
		changed = true
	}
	ip, err := incus.GetSystemContainerIP(corepart.UI)
	if err != nil {
		return err
	}
	parts := corepart.Native()
	spec := corepart.UISpec(image, ip)
	replaced, err := ensureCorePart(ctx, parts, spec, changed || opts.Restart, opts.Start)
	if err != nil {
		return err
	}
	if replaced {
		return parts.Commit(ctx, corepart.UI)
	}
	return nil
}

// writeUIFiles writes the dashboard's folder without the release files: its bridge token and, once the Control
// Panel or Spine wrote it, its env file.
func writeUIFiles() (bool, error) {
	if err := os.MkdirAll(corepart.UIEtc(), 0o700); err != nil {
		return false, err
	}
	bridge, err := BridgeToken()
	if err != nil {
		return false, err
	}
	changed, err := corepart.WriteFile(filepath.Join(corepart.UIEtc(), "ui-bridge-token"), []byte(bridge))
	if err != nil {
		return false, err
	}
	if raw, err := os.ReadFile(UIEnvHostPath); err == nil {
		c, err := corepart.WriteEnv(filepath.Join(corepart.UIEtc(), "ui.env"), corepart.ParseEnv(raw))
		if err != nil {
			return false, err
		}
		changed = changed || c
	}
	return changed, os.MkdirAll(corepart.UIDataDir, 0o700)
}
