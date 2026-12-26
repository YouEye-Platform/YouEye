package systemupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// An OCI container whose entry point runs under LXC's init does not stop cleanly by Incus's stop: that init answers
// it by sending SIGTERM to every process and SIGKILL one second after the last one exits, whatever time the stop
// allows, so a database (an app's own PostgreSQL, YouEye's shared one) is cut off in its shutdown checkpoint and
// starts with crash recovery. The Control Panel stops such a container by letting its app finish first
// (control-panel/src/lib/incus/snapshot.ts letAppFinish); the checkpoint, the recovery fence and the update's own
// restarts do the same here.

// coreWriterStopSeconds is the time a writer gets to stop: its app's own stop, then Incus's.
const coreWriterStopSeconds = 60

// coreOwnInits are the entry points Incus runs as PID 1 themselves (Incus driver_lxc.go); any other runs under LXC's init.
var coreOwnInits = map[string]bool{"/init": true, "/sbin/init": true, "/s6-init": true, "/usr/bin/init": true}

// coreIncusImages is where Incus keeps its images' files on the host (a split image's metadata tarball by fingerprint).
var coreIncusImages = "/var/lib/incus/images"

var coreStopSignalPattern = regexp.MustCompile(`^[A-Z0-9]+$`)

var coreImageFingerprint = regexp.MustCompile(`^[a-f0-9]{12,64}$`)

// appStopSignal is the signal that stops name's app cleanly when Incus's own stop does not (an OCI container under
// LXC's init), or "" for any other container (a system container, an image with its own init) and for one whose
// entry point cannot be learned.
func (p NativeCoreCheckpoint) appStopSignal(ctx context.Context, name string) (string, error) {
	raw, err := p.capture(ctx, "incus", "query", "/1.0/instances/"+name)
	if err != nil {
		return "", err
	}
	var instance struct {
		Config         map[string]string `json:"config"`
		ExpandedConfig map[string]string `json:"expanded_config"`
	}
	if json.Unmarshal(raw, &instance) != nil {
		return "", fmt.Errorf("instance %s is unreadable", name)
	}
	config := instance.ExpandedConfig
	if config == nil {
		config = instance.Config
	}
	if config["volatile.container.oci"] != "true" && config["image.type"] != "oci" {
		return "", nil
	}
	if coreConfigTrue(config["boot.autorestart"]) {
		// Incus starts such a container again when its app exits by itself (the core parts carry it): only
		// Incus's stop, an API stop, keeps it stopped, so its own stop would only start it again. Incus's stop
		// follows, as before this change.
		return "", nil
	}
	signal, entrypoint := coreImageStopFacts(config["volatile.base_image"])
	if fields := strings.Fields(config["oci.entrypoint"]); len(fields) > 0 {
		entrypoint = fields[0]
	}
	if entrypoint == "" || coreOwnInits[entrypoint] {
		return "", nil
	}
	return signal, nil
}

// coreConfigTrue reads an Incus boolean key the way Incus does.
func coreConfigTrue(value string) bool {
	switch strings.ToLower(value) {
	case "true", "1", "yes", "on":
		return true
	}
	return false
}

// coreImageStopFacts reads an image's stop signal and entry point from its OCI runtime config (config.json in the
// metadata tarball Incus keeps). An image whose metadata can't be read stops with TERM, as Docker without a
// STOPSIGNAL; its entry point is then unknown ("").
func coreImageStopFacts(fingerprint string) (signal, entrypoint string) {
	signal = "TERM"
	if !coreImageFingerprint.MatchString(fingerprint) {
		return signal, ""
	}
	file, err := os.Open(filepath.Join(coreIncusImages, fingerprint))
	if err != nil {
		return signal, ""
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, 8<<20+1))
	if err != nil || len(raw) > 8<<20 {
		return signal, ""
	}
	var reader io.Reader = bytes.NewReader(raw)
	if len(raw) > 2 && raw[0] == 0x1f && raw[1] == 0x8b {
		if reader, err = gzip.NewReader(bytes.NewReader(raw)); err != nil {
			return signal, ""
		}
	}
	archive := tar.NewReader(io.LimitReader(reader, 64<<20))
	for {
		header, err := archive.Next()
		if err != nil {
			return signal, ""
		}
		if strings.TrimPrefix(header.Name, "./") != "config.json" {
			continue
		}
		var config struct {
			Annotations map[string]string `json:"annotations"`
			Process     struct {
				Args []string `json:"args"`
			} `json:"process"`
		}
		if json.NewDecoder(io.LimitReader(archive, 1<<20)).Decode(&config) != nil {
			return signal, ""
		}
		if declared := coreNormalStopSignal(config.Annotations["org.opencontainers.image.stopSignal"]); declared != "" {
			signal = declared
		}
		if len(config.Process.Args) > 0 {
			entrypoint = config.Process.Args[0]
		}
		return signal, entrypoint
	}
}

// coreNormalStopSignal turns an image's STOPSIGNAL ("SIGINT", "INT", "2") into the name kill -s takes, or "".
func coreNormalStopSignal(value string) string {
	value = strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(value)), "SIG")
	numbers := map[string]string{"1": "HUP", "2": "INT", "3": "QUIT", "9": "KILL", "10": "USR1", "12": "USR2", "15": "TERM", "28": "WINCH"}
	if name, ok := numbers[value]; ok {
		return name
	}
	if value == "" || !coreStopSignalPattern.MatchString(value) || strings.Trim(value, "0123456789") == "" {
		return ""
	}
	return value
}

// coreAppStopScript stops the app inside its container: the PostgreSQL postmaster when there is one (after a
// CHECKPOINT, with SIGINT, its fast shutdown), else the lowest process whose parent is PID 1 (the entry point LXC's
// init started) with $1. It waits up to $2 seconds for it to exit (the CHECKPOINT is bounded: 5 s to connect, 30 s to run). Exit 0: it exited (the container stops by itself
// when nothing else is left); 2: still running at the time limit; 3: it could not be signalled; 4: no sleep to wait
// with (nothing was sent); 5: no app process found. The Control Panel's appStopScript, with the CHECKPOINT bounded.
const coreAppStopScript = `sig=$1; n=$2; t=; pg=' '
for s in /proc/[0-9]*/stat; do
  line=; read -r line < "$s" 2>/dev/null || continue
  p=${line%% *}; c=${line#*(}; c=${c%)*}; rest=${line##*) }; set -- $rest
  [ "$c" = postgres ] && pg="$pg$p "
  [ "$2" = 1 ] || continue
  if [ -z "$t" ] || [ "$p" -lt "$t" ]; then t=$p; fi
done
for p in $pg; do
  line=; read -r line < "/proc/$p/stat" 2>/dev/null || continue
  rest=${line##*) }; set -- $rest
  case "$pg" in *" $2 "*) ;; *) t=$p; sig=INT; break ;; esac
done
[ -n "$t" ] || exit 5
command -v sleep >/dev/null 2>&1 || exit 4
if [ "$sig" = INT ] && case "$pg" in *" $t "*) true ;; *) false ;; esac && command -v psql >/dev/null 2>&1; then
  PGCONNECT_TIMEOUT=5 PGOPTIONS='-c statement_timeout=30s' psql -X -U "${POSTGRES_USER:-postgres}" -d postgres -Atqc CHECKPOINT >/dev/null 2>&1
fi
kill -s "$sig" "$t" 2>/dev/null || exit 3
i=0
while kill -0 "$t" 2>/dev/null; do
  [ "$i" -ge "$n" ] && exit 2
  sleep 1; i=$((i+1))
done
exit 0`

// coreAppStopSettle bounds the wait for a container to read Stopped steadily after its app exited (Incus finishes
// the stop that the app's exit began; meanwhile its state may not be readable and a start or stop asked then fails).
var coreAppStopSettle = 10 * time.Second

// coreAppStopSteady is how long a container must read Stopped before the stop counts as finished.
var coreAppStopSteady = 3 * time.Second

// letAppFinish gives an OCI app under LXC's init its own stop signal and up to seconds to exit, before Incus's
// stop. It reports whether the container stopped with it. It never fails: a container it could not stop this way
// is left to Incus's stop, as before.
func (p NativeCoreCheckpoint) letAppFinish(ctx context.Context, name string, seconds int) bool {
	signal, err := p.appStopSignal(ctx, name)
	if err != nil || signal == "" || !coreStopSignalPattern.MatchString(signal) {
		return false
	}
	// The exec outlives the script's own wait (and its bounded CHECKPOINT), and its end is expected to be odd: the
	// container goes down with the app. Neither is a failure for the journal.
	_, err = p.run(ctx, time.Duration(seconds)*time.Second+coreAppStopMargin, true, "incus", "exec", name, "--", "sh", "-c", coreAppStopScript, "youeye-app-stop", signal, fmt.Sprint(seconds))
	var command *coreNativeCommandError
	if err != nil && errors.As(err, &command) && command.ExitCode >= 2 && command.ExitCode <= 5 {
		// 2: still running at the time limit; 3: could not be signalled; 4, 5: nothing sent. Incus's stop follows.
		if command.ExitCode == 2 {
			coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("%s's app did not exit within %d s of SIG%s; stopping the container", name, seconds, signal))
		}
		return p.settledStopped(ctx, name, 0)
	}
	// The app exited (0), or the exec ended as the container went down with it (137, another status, or none).
	stopped := p.settledStopped(ctx, name, coreAppStopSettle)
	if stopped {
		coreCheckpointNotice(slog.LevelInfo, fmt.Sprintf("%s stopped with its app (SIG%s)", name, signal))
	}
	return stopped
}

// settledStopped waits up to settle for name to read Stopped for coreAppStopSteady; a container still running 2 s
// into the wait is kept up by other processes (Incus's stop follows). With no settle time it looks once.
func (p NativeCoreCheckpoint) settledStopped(ctx context.Context, name string, settle time.Duration) bool {
	start := time.Now()
	var since time.Time
	for {
		state, err := p.instanceStatus(ctx, name)
		now := time.Now()
		if err == nil && state == "Stopped" {
			if since.IsZero() {
				since = now
			}
			if settle == 0 || now.Sub(since) >= coreAppStopSteady {
				return true
			}
		} else {
			since = time.Time{}
			if err == nil && state == "Running" && now.Sub(start) >= 2*time.Second {
				return false
			}
		}
		if settle == 0 || now.Sub(start) >= settle {
			return false
		}
		timer := time.NewTimer(500 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false
		case <-timer.C:
		}
	}
}

// coreAppStopMargin is what an app's stop may take beyond its own wait: the bounded CHECKPOINT and the exec itself.
const coreAppStopMargin = time.Minute

// run is capture with its own time limit; quiet leaves an expected failure out of the journal (runCoreNative).
func (p NativeCoreCheckpoint) run(ctx context.Context, limit time.Duration, quiet bool, program string, args ...string) ([]byte, error) {
	if p.Capture != nil {
		return p.Capture(ctx, program, args...)
	}
	return runCoreNative(ctx, limit, quiet, program, args...)
}

// instanceStatus looks at name's state quietly: while Incus stops it, a look may fail.
func (p NativeCoreCheckpoint) instanceStatus(ctx context.Context, name string) (string, error) {
	raw, err := p.run(ctx, 2*time.Minute, true, "incus", "query", "/1.0/instances/"+name)
	if err != nil {
		return "", err
	}
	var instance struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(raw, &instance) != nil {
		return "", fmt.Errorf("instance %s is unreadable", name)
	}
	return instance.Status, nil
}

// stopWriter stops one fenced container: the DHCP clients of its app connections go first (endConnectionDhcpClients),
// then its app's own stop (letAppFinish), then Incus's. What decides is the container's state afterwards, not the
// command's acknowledgement: a stop that Incus reports as failed while the container did stop (it was already on its
// way down) counts as stopped. An app's container that still runs after both is stopped by force, in the checkpoint
// as in the recovery fence: one app that ignores its stop must not end an update, nor hold its undo up. A container of
// YouEye's own is forced only on the recovery fence's last try (forceStop), so that a box is never left closed for a
// container that does not stop by itself. A forced stop is said in the journal.
func (p NativeCoreCheckpoint) stopWriter(ctx context.Context, name string) error {
	p.endConnectionDhcpClients(ctx, name)
	if p.letAppFinish(ctx, name, coreWriterStopSeconds) {
		return nil
	}
	_, err := p.capture(ctx, "incus", "stop", name, fmt.Sprintf("--timeout=%d", coreWriterStopSeconds))
	if err == nil {
		return nil
	}
	if state, stateErr := p.instanceStatus(ctx, name); stateErr == nil && state == "Stopped" {
		return nil
	}
	platform := strings.HasPrefix(name, "youeye-")
	if platform && !p.forceStop {
		return err
	}
	line := fmt.Sprintf("%s did not stop (%v); stopping it by force", name, err)
	if platform {
		line += ", the recovery's last try"
	}
	coreCheckpointNotice(slog.LevelWarn, line)
	if _, forceErr := p.capture(ctx, "incus", "stop", name, "--force"); forceErr != nil {
		if state, stateErr := p.instanceStatus(ctx, name); stateErr == nil && state == "Stopped" {
			return nil
		}
		return forceErr
	}
	return nil
}

// coreRestartStopsPath names the containers LetRunningAppsFinish stopped for a restart of the host. It is in /run,
// so the restart removes it: a file that is still there means the restart did not happen (the request failed after
// it was accepted, or the child died before it), and the recovery fence starts the shared PostgreSQL again from it.
var coreRestartStopsPath = "/run/youeye/core-restart-stops.json"

func readCoreRestartStops() map[string]bool {
	stops := map[string]bool{}
	raw, err := os.ReadFile(coreRestartStopsPath)
	if err != nil {
		return stops
	}
	var names []string
	if json.Unmarshal(raw, &names) == nil {
		for _, name := range names {
			if coreContainerName.MatchString(name) {
				stops[name] = true
			}
		}
	}
	return stops
}

func writeCoreRestartStops(stops map[string]bool) error {
	if len(stops) == 0 {
		err := os.Remove(coreRestartStopsPath)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	names := []string{}
	for name := range stops {
		names = append(names, name)
	}
	raw, _ := json.Marshal(names)
	if err := os.MkdirAll(filepath.Dir(coreRestartStopsPath), 0700); err != nil {
		return err
	}
	return atomicWrite(coreRestartStopsPath, raw, 0600)
}

// LetRunningAppsFinish runs before an update's own restart of the host (into the new System image, or back into the
// previous one in a recovery). Incus stops every container at shutdown the way its stop does, so an OCI app under
// LXC's init would be cut off. The checkpoint stopped the fenced containers already; what still runs then is the
// shared PostgreSQL. Each running container whose app can finish by itself gets its stop first (a database 120 s,
// any other 60 s); it is named in coreRestartStopsPath before its stop, and taken out again when it did not stop. It
// returns what to do when the restart is not requested after all: start those again.
func (p NativeCoreCheckpoint) LetRunningAppsFinish(ctx context.Context) (undo func(context.Context)) {
	raw, err := p.capture(ctx, "incus", "list", "--format=json")
	if err != nil {
		return func(context.Context) {}
	}
	var instances []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
	}
	if json.Unmarshal(raw, &instances) != nil {
		return func(context.Context) {}
	}
	stops := readCoreRestartStops()
	stopped := []string{}
	for _, instance := range instances {
		if instance.Status != "Running" || !coreContainerName.MatchString(instance.Name) {
			continue
		}
		stops[instance.Name] = true
		if err := writeCoreRestartStops(stops); err != nil {
			// Without the record a restart that does not happen could leave PostgreSQL stopped for the fence:
			// Incus's own stop at shutdown follows instead, as before.
			coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("the containers' own stops before the restart are left out: %v", err))
			break
		}
		seconds := coreWriterStopSeconds
		if instance.Name == "youeye-postgres" {
			seconds = 2 * coreWriterStopSeconds
		}
		p.endConnectionDhcpClients(ctx, instance.Name)
		if p.letAppFinish(ctx, instance.Name, seconds) {
			stopped = append(stopped, instance.Name)
			continue
		}
		if state, err := p.instanceStatus(ctx, instance.Name); err == nil && state == "Running" {
			delete(stops, instance.Name) // Incus's stop at shutdown is its stop
			_ = writeCoreRestartStops(stops)
			continue
		}
		// Not seen stopped in time, nor running: its app may still be finishing (PostgreSQL past its wait). It
		// stays named, and the undo starts it as well.
		stopped = append(stopped, instance.Name)
	}
	return func(ctx context.Context) {
		p.startRestartStopped(ctx, stopped)
	}
}

// startRestartStopped starts the containers LetRunningAppsFinish stopped for a restart that did not happen, and
// takes them out of its record. One whose state can't be read is started all the same; one that could not be
// started stays in the record for the next try.
func (p NativeCoreCheckpoint) startRestartStopped(ctx context.Context, names []string) {
	stops := readCoreRestartStops()
	for _, name := range names {
		if state, err := p.instanceStatus(ctx, name); err != nil || state != "Running" {
			if _, err := p.run(ctx, 2*time.Minute, true, "incus", "start", name); err != nil {
				if state, look := p.instanceStatus(ctx, name); look == nil && state == "Running" {
					delete(stops, name) // it was running after all
					continue
				}
				coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("%s could not be started again after the restart did not happen: %v", name, err))
				continue
			}
		}
		delete(stops, name)
	}
	_ = writeCoreRestartStops(stops)
}

// startPostgresStoppedForRestart: the recovery fence's look at coreRestartStopsPath. A shared PostgreSQL this boot's
// update stopped for a restart that did not happen is started again (its stop was ours, not someone else's); one
// stopped otherwise is still refused by the checks that follow.
func (p NativeCoreCheckpoint) startPostgresStoppedForRestart(ctx context.Context) {
	if !readCoreRestartStops()["youeye-postgres"] {
		return
	}
	coreCheckpointNotice(slog.LevelWarn, "the shared PostgreSQL was stopped for a restart of the host that did not happen; starting it again")
	p.startRestartStopped(ctx, []string{"youeye-postgres"})
}
