// Package coretry runs a core part from a locally built image on a test box, and undoes it (`youeye core try`).
//
// A developer's quick loop between full builds: the Control Panel's or the dashboard's image, built from a branch,
// takes the part's place the way a System update's apply step does (corepart.Replace keeps the release's container
// as <name>-previous), with the same waits and the same schema step; a failure gives the kept container back by
// itself. The release's container stays until the try is kept (--keep commits it), so --undo is a rename. Whatever
// makes the part from the release again (a deploy, corepart.UndoTry) ends a try too. A try holds the platform's
// lifecycle lock shared, as ordinary work does, so a System update does not begin meanwhile.
package coretry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// Runner does the swaps. Every hook is required.
type Runner struct {
	Parts corepart.Parts
	// Admit holds the platform as ordinary work does, for the whole command: it refuses while a System update, a
	// recovery or an independent copy is unfinished, and keeps one from beginning until release is called.
	Admit func() (release func(), err error)
	// Load loads an OCI image archive that must be the image expect names (sha256:<manifest digest>).
	Load func(ctx context.Context, file, expect string) (corepart.Image, error)
	// Release loads the installed release's image of role (cp, ui).
	Release func(ctx context.Context, role string) (corepart.Image, error)
	// Spec is a core container made from image, its host folder written.
	Spec func(ctx context.Context, name string, image corepart.Image) (corepart.Spec, error)
	// Ready waits, bounded, until a core container answers.
	Ready func(ctx context.Context, name string) error
	// Schema runs a part's schema step (role cp or ui) for the marker its folder holds and waits for it, bounded.
	Schema func(ctx context.Context, role string) error
	// Say prints a progress line.
	Say func(format string, args ...any)
	// Now names a try's schema request (time.Now when nil).
	Now func() time.Time
}

// Part is what a try swaps: its release role and its containers, in the order they are made.
type Part struct {
	Role  string
	Names []string
}

// PartOf is control (the Control Panel and YouEye ID, which run the same image) or ui (the dashboard).
func PartOf(name string) (Part, error) {
	switch name {
	case "control", "cp":
		return Part{Role: "cp", Names: []string{corepart.Control, corepart.Identity}}, nil
	case "ui":
		return Part{Role: "ui", Names: []string{corepart.UI}}, nil
	}
	return Part{}, fmt.Errorf("unknown part %q: control or ui", name)
}

func (r Runner) say(format string, args ...any) {
	if r.Say != nil {
		r.Say(format, args...)
	}
}

// admit holds the platform, mends what a try cut short or a System update left over a try (healed is true when it
// gave a part its kept container back), and refuses while a part is missing or an update's replacement waits.
func (r Runner) admit(ctx context.Context, part Part) (release func(), healed bool, err error) {
	release, err = r.Admit()
	if err != nil {
		return nil, false, err
	}
	healed, err = r.check(ctx, part)
	if err != nil {
		release()
		return nil, false, err
	}
	return release, healed, nil
}

// check runs with the platform held, so no update and no other try is under way: what it finds half done was cut
// short.
func (r Runner) check(ctx context.Context, part Part) (healed bool, err error) {
	for _, name := range part.Names {
		current, found, err := r.Parts.Inspect(ctx, name)
		if err != nil {
			return healed, err
		}
		previous, kept, err := r.Parts.Inspect(ctx, name+corepart.PreviousSuffix)
		if err != nil {
			return healed, err
		}
		if found && kept && corepart.IsTry(previous) && !corepart.IsTry(current) {
			// A release's container beside a tried -previous: a System update replaced a tried part, or an --undo of
			// a kept try was cut short once the release's container was made. The tried one goes either way; the
			// release's may still need starting (below).
			r.say("Removing %s%s: a tried container the release's replaced", name, corepart.PreviousSuffix)
			if err := r.Parts.Commit(ctx, name); err != nil {
				return healed, err
			}
			healed = true
			kept = false
		}
		switch {
		case !found && !kept:
			return healed, fmt.Errorf("%s is missing: set the box up first", name)
		case !found:
			// A replacement cut short (the command stopped while the new container was being made): the kept one gets
			// its name back.
			r.say("%s is missing and %s%s is there: a replacement was cut short; giving it its name back", name, name, corepart.PreviousSuffix)
			if err := r.Parts.Restore(ctx, name, true); err != nil {
				return healed, err
			}
			if err := r.Ready(ctx, name); err != nil {
				return healed, err
			}
			healed = true
		case !kept && !corepart.IsTry(current) && (!current.Running() || corepart.Held(current)):
			// A try cut short while it stopped or held the release's container, or after it gave a pending try's
			// back stopped: it runs again, released.
			r.say("%s is stopped or held: a try was cut short; starting it again", name)
			if err := r.Parts.Restore(ctx, name, true); err != nil {
				return healed, err
			}
			if err := r.Ready(ctx, name); err != nil {
				return healed, err
			}
			healed = true
		case kept && !corepart.IsTry(current):
			return healed, fmt.Errorf("%s%s is there: a System update's replacement of %s is not committed (youeye update core prune removes what a finished update left)", name, corepart.PreviousSuffix, name)
		}
	}
	// A try cut short left the image it loaded: it goes unless a container uses it. One that can't be removed now
	// keeps its name for the next command and holds up nothing.
	if raw, err := os.ReadFile(corepart.TryImagePath()); err == nil {
		if err := r.Parts.PruneImage(ctx, strings.TrimSpace(string(raw))); err != nil {
			r.say("the image a cut-short try loaded was not removed: %v", err)
		} else if err := os.Remove(corepart.TryImagePath()); err != nil {
			return healed, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return healed, err
	}
	// A try cut short before its tried container was made left its own marker in the folder.
	main := part.Names[0]
	if backup := corepart.MarkerBackupPath(main); backup != "" {
		raw, err := os.ReadFile(backup)
		switch {
		case errors.Is(err, os.ErrNotExist):
		case err != nil:
			return healed, err
		default:
			current, _, err := r.Parts.Inspect(ctx, main)
			if err != nil {
				return healed, err
			}
			// Only over the try's own marker: a deploy or an update since wrote the release's, which stays.
			if !corepart.IsTry(current) && tryMarkerInFolder(main) {
				if _, err := corepart.WriteFile(corepart.MarkerPath(main), raw); err != nil {
					return healed, err
				}
			}
			if err := os.Remove(backup); err != nil {
				return healed, err
			}
		}
	}
	return healed, nil
}

// marker is a part's core-component.json.
type marker struct {
	Schema         string `json:"schema"`
	Role           string `json:"role"`
	RequestID      string `json:"requestId"`
	ManifestSHA256 string `json:"manifestSHA256"`
	ArtifactSHA256 string `json:"artifactSHA256"`
}

// tryMarker is the release's marker under a request of this try's own (the image's digest and the time): the part
// runs the image's schema step for it (a receipt is per request, so a try cut short never blocks a later one), and
// the release and file it names stay the installed ones.
func tryMarker(original, role string, image corepart.Image, now time.Time) ([]byte, error) {
	var m marker
	if err := json.Unmarshal([]byte(original), &m); err != nil || m.Schema != "youeye.core-component.v1" || m.Role != role {
		return nil, fmt.Errorf("the part's component marker is unreadable")
	}
	digest := strings.TrimPrefix(image.Digest, "sha256:")
	if len(digest) < 16 {
		return nil, fmt.Errorf("invalid image digest %q", image.Digest)
	}
	m.RequestID = fmt.Sprintf("try-%s-%d", digest[:16], now.Unix())
	return json.Marshal(m)
}

// tryMarkerInFolder is true when the part's folder holds a marker a try wrote (tryMarker).
func tryMarkerInFolder(name string) bool {
	raw, err := os.ReadFile(corepart.MarkerPath(name))
	if err != nil {
		return false
	}
	var m marker
	return json.Unmarshal(raw, &m) == nil && strings.HasPrefix(m.RequestID, "try-")
}

// original is the marker before the first try: the one a tried container kept, else the folder's ("" for none).
func originalMarker(current corepart.Instance, name string) (string, error) {
	if corepart.IsTry(current) {
		return current.Config[corepart.KeyTryMarker], nil
	}
	path := corepart.MarkerPath(name)
	if path == "" {
		return "", nil
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return "", nil
	}
	return string(raw), err
}

// Try runs part from the image in file, which must be expect. An earlier try still pending is undone first, so the
// release's container stays the one kept. Any failure once something changed gives the kept container back. keep
// commits the try: the release's container goes and --undo has to make the part from the release's image.
func (r Runner) Try(ctx context.Context, partName, file, expect string, keep bool) error {
	part, err := PartOf(partName)
	if err != nil {
		return err
	}
	release, _, err := r.admit(ctx, part)
	if err != nil {
		return err
	}
	defer release()
	image, err := r.Load(ctx, file, expect)
	if err != nil {
		return err
	}
	// Named until the try ends (whatever happens to the image is settled by then); a try cut short leaves the name.
	if _, err := corepart.WriteFile(corepart.TryImagePath(), []byte(image.Fingerprint)); err != nil {
		return errors.Join(err, r.Parts.PruneImage(ctx, image.Fingerprint))
	}
	defer os.Remove(corepart.TryImagePath())
	// Until something changes, a refusal leaves no loaded image behind that nothing uses.
	refuse := func(err error) error {
		if prune := r.Parts.PruneImage(ctx, image.Fingerprint); prune != nil {
			return errors.Join(err, prune)
		}
		return err
	}
	// An image that was there already may have gone with another part's commit before it was named: loaded again.
	if held, err := r.Parts.HasImage(ctx, image.Fingerprint); err != nil {
		return refuse(err)
	} else if !held {
		if image, err = r.Load(ctx, file, expect); err != nil {
			return err
		}
	}
	if same, err := r.allRun(ctx, part, image); err != nil {
		return refuse(err)
	} else if same {
		verb := "runs"
		if len(part.Names) > 1 {
			verb = "run"
		}
		r.say("%s already %s %s", strings.Join(part.Names, " and "), verb, image.Digest)
		if keep {
			return r.keep(ctx, part)
		}
		return nil
	}
	main := part.Names[0]
	current, _, err := r.Parts.Inspect(ctx, main)
	if err != nil {
		return refuse(err)
	}
	original, err := originalMarker(current, main)
	if err != nil {
		return refuse(err)
	}
	var markerBytes []byte
	if original != "" {
		now := time.Now
		if r.Now != nil {
			now = r.Now
		}
		if markerBytes, err = tryMarker(original, part.Role, image, now()); err != nil {
			return refuse(err)
		}
	}
	// An earlier try still pending goes first: the container kept stays the release's. Its image goes with it, which
	// may be this one (tried before and stopped since): it is loaded again.
	undone := false
	for _, name := range part.Names {
		tried, _, err := r.Parts.UndoTry(ctx, name)
		if err != nil {
			return r.rollback(ctx, part, image, original, nil, fmt.Errorf("undo the earlier try of %s: %w", name, err))
		}
		undone = undone || tried
	}
	if undone {
		reloaded, err := r.Load(ctx, file, expect)
		if err != nil {
			return r.rollback(ctx, part, image, original, nil, err)
		}
		image = reloaded
		if _, err := corepart.WriteFile(corepart.TryImagePath(), []byte(image.Fingerprint)); err != nil {
			return r.rollback(ctx, part, image, original, nil, err)
		}
	}
	if markerBytes != nil {
		if _, err := corepart.WriteFile(corepart.MarkerBackupPath(main), []byte(original)); err != nil {
			return r.rollback(ctx, part, image, original, nil, err)
		}
		if _, err := corepart.WriteFile(corepart.MarkerPath(main), markerBytes); err != nil {
			return r.rollback(ctx, part, image, original, nil, err)
		}
	}
	var made []string
	for _, name := range part.Names {
		spec, err := r.Spec(ctx, name, image)
		if err != nil {
			return r.rollback(ctx, part, image, original, made, err)
		}
		config := map[string]string{}
		for key, value := range spec.Config {
			config[key] = value
		}
		config[corepart.KeyTry] = "true"
		config[corepart.KeyTryMarker] = original
		spec.Config = config
		r.say("Making %s from %s", name, image.Digest)
		made = append(made, name)
		if err := r.Parts.Replace(ctx, spec); err != nil {
			return r.rollback(ctx, part, image, original, made, err)
		}
		if name == main && markerBytes != nil {
			// The tried container keeps the marker now (KeyTryMarker).
			if err := os.Remove(corepart.MarkerBackupPath(main)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return r.rollback(ctx, part, image, original, made, err)
			}
		}
		if err := r.Ready(ctx, name); err != nil {
			return r.rollback(ctx, part, image, original, made, err)
		}
		if name == main && markerBytes != nil {
			r.say("Running the %s schema step of %s", part.Role, image.Digest)
			if err := r.Schema(ctx, part.Role); err != nil {
				return r.rollback(ctx, part, image, original, made, fmt.Errorf("schema step: %w", err))
			}
		}
	}
	if keep {
		return r.keep(ctx, part)
	}
	return nil
}

// allRun is true when every container of part already runs image as a try.
func (r Runner) allRun(ctx context.Context, part Part, image corepart.Image) (bool, error) {
	for _, name := range part.Names {
		current, found, err := r.Parts.Inspect(ctx, name)
		if err != nil || !found {
			return false, err
		}
		if !corepart.IsTry(current) || current.Config[corepart.KeyImage] != image.Digest || !current.Running() {
			return false, nil
		}
	}
	return true, nil
}

// rollback ends a failed try: each container made is removed and the one it kept gets its name back (the release's,
// or a try kept with --keep; a pending earlier try was undone already), the original marker is written back, the
// parts start in order and the tried image goes.
func (r Runner) rollback(ctx context.Context, part Part, image corepart.Image, original string, made []string, cause error) error {
	r.say("The try failed: %v", cause)
	errs := []error{cause}
	for i := len(made) - 1; i >= 0; i-- {
		if err := r.Parts.Restore(ctx, made[i], false); err != nil && !errors.Is(err, corepart.ErrNotFound) {
			errs = append(errs, fmt.Errorf("restore %s: %w", made[i], err))
		}
	}
	if path := corepart.MarkerPath(part.Names[0]); path != "" && original != "" {
		if _, err := corepart.WriteFile(path, []byte(original)); err != nil {
			errs = append(errs, fmt.Errorf("write back the component marker: %w", err))
		} else if err := os.Remove(corepart.MarkerBackupPath(part.Names[0])); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	for _, name := range part.Names {
		if err := r.Parts.Start(ctx, name); err != nil {
			errs = append(errs, err)
			continue
		}
		if err := r.Ready(ctx, name); err != nil {
			errs = append(errs, fmt.Errorf("after the roll back: %w", err))
		}
	}
	if err := r.Parts.PruneImage(ctx, image.Fingerprint); err != nil {
		errs = append(errs, err)
	}
	if len(errs) == 1 {
		if digest, _, err := r.Parts.ImageDigest(ctx, part.Names[0]); err == nil {
			return fmt.Errorf("%w (rolled back: %s runs %s again)", cause, part.Names[0], digest)
		}
	}
	return errors.Join(errs...)
}

// Keep commits a pending try of part: the release's container it kept goes (its image too when nothing uses it).
func (r Runner) Keep(ctx context.Context, partName string) error {
	part, err := PartOf(partName)
	if err != nil {
		return err
	}
	release, _, err := r.admit(ctx, part)
	if err != nil {
		return err
	}
	defer release()
	return r.keep(ctx, part)
}

func (r Runner) keep(ctx context.Context, part Part) error {
	for _, name := range part.Names {
		current, _, err := r.Parts.Inspect(ctx, name)
		if err != nil {
			return err
		}
		if !corepart.IsTry(current) {
			return fmt.Errorf("%s runs no tried image", name)
		}
		if err := r.Parts.Commit(ctx, name); err != nil {
			return err
		}
	}
	r.say("Kept: the release's %s container is gone; --undo makes it from the release's image again", part.Role)
	return nil
}

// Undo puts the release's image back: a pending try gives the kept container back; a kept try is replaced by a
// container made from the release's image, as a deploy does. tried is false when part runs no tried image and
// nothing was cut short. On a failure every container of the part is started again, whatever it runs; a kept try
// that comes back so runs under the release's marker (UndoTry wrote it back), and its container still holds that
// marker for the next --undo.
func (r Runner) Undo(ctx context.Context, partName string) (tried bool, err error) {
	part, err := PartOf(partName)
	if err != nil {
		return false, err
	}
	release, healed, err := r.admit(ctx, part)
	if err != nil {
		return healed, err
	}
	defer release()
	tried = healed
	defer func() {
		if err == nil {
			return
		}
		for _, name := range part.Names {
			if start := r.Parts.Start(ctx, name); start != nil {
				err = errors.Join(err, start)
			}
		}
	}()
	fromRelease := map[string]bool{}
	for _, name := range part.Names {
		t, still, err := r.Parts.UndoTry(ctx, name)
		if err != nil {
			return true, err
		}
		tried = tried || t
		fromRelease[name] = still
	}
	if !tried {
		return false, nil
	}
	var image *corepart.Image
	for _, name := range part.Names {
		if !fromRelease[name] {
			if err := r.Parts.Start(ctx, name); err != nil {
				return true, err
			}
			if err := r.Ready(ctx, name); err != nil {
				return true, err
			}
			continue
		}
		if image == nil {
			loaded, err := r.Release(ctx, part.Role)
			if err != nil {
				return true, fmt.Errorf("the release's %s image: %w", part.Role, err)
			}
			image = &loaded
		}
		spec, err := r.Spec(ctx, name, *image)
		if err != nil {
			return true, err
		}
		r.say("Making %s from the release's %s", name, image.Digest)
		if err := r.Parts.Replace(ctx, spec); err != nil {
			// The kept try may be <name>-previous already, with nothing in its place: give it its name back.
			if restore := r.Parts.Restore(ctx, name, true); restore != nil {
				err = errors.Join(err, restore)
			}
			return true, err
		}
		if err := r.Ready(ctx, name); err != nil {
			if restore := r.Parts.Restore(ctx, name, true); restore != nil {
				err = errors.Join(err, restore)
			}
			return true, err
		}
		if err := r.Parts.Commit(ctx, name); err != nil {
			return true, err
		}
	}
	return true, nil
}
