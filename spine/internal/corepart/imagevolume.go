package corepart

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// A power cut while Incus unpacks an image into its storage volume can leave the volume half-made: on ZFS the
// image's dataset is there, but its @readonly snapshot, which every container of that image is cloned from, is not.
// Incus still counts the volume as ready, so every create from that image fails ("zfs clone …@readonly: dataset
// does not exist") until the volume is deleted. A cut a moment earlier leaves only Incus' record of the volume, with
// no dataset, and every create fails at that record ("Storage volume record already exists"). Deleting the volume is
// safe: the image itself stays, and Incus makes the volume again from it on the next create. A core part's failed
// create repairs its image's volume and tries again, so an update cut short by a power cut can be tried again.

// Pool is the storage pool the core parts' root disks (and so their image volumes) are in.
const Pool = "default"

// readonlySnapshot is the snapshot Incus' ZFS driver takes once an image volume is complete.
const readonlySnapshot = "readonly"

// recordExists is Incus' answer to a create whose image volume it has a record of and no dataset. Incus makes an
// image's volume under a lock, so this is never the answer while another create is still making it.
const recordExists = "Storage volume record already exists"

// ZFS answers whether a dataset or snapshot exists.
type ZFS interface {
	Exists(ctx context.Context, name string) (bool, error)
}

// HostZFS is the host's zfs command.
type HostZFS struct{}

// Exists implements ZFS.
func (HostZFS) Exists(ctx context.Context, name string) (bool, error) {
	cmd := exec.CommandContext(ctx, "zfs", "list", "-H", "-o", "name", "-t", "all", name)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	out, err := cmd.CombinedOutput()
	if err == nil {
		return true, nil
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && strings.Contains(string(out), "does not exist") {
		return false, nil
	}
	return false, fmt.Errorf("zfs list %s: %v: %s", name, err, strings.TrimSpace(string(out)))
}

// RepairImageVolume deletes fingerprint's image volume in Pool when it is half-made; repaired says it did. With no
// ZFS to ask, on another storage driver, or with no such volume, it does nothing.
func (p Parts) RepairImageVolume(ctx context.Context, fingerprint string) (repaired bool, err error) {
	if p.ZFS == nil || fingerprint == "" {
		return false, nil
	}
	var pool struct {
		Driver string            `json:"driver"`
		Config map[string]string `json:"config"`
	}
	if found, err := p.API.Get(ctx, "/1.0/storage-pools/"+Pool, &pool); err != nil || !found {
		return false, err
	}
	dataset := pool.Config["zfs.pool_name"]
	if pool.Driver != "zfs" || dataset == "" {
		return false, nil
	}
	volumePath := "/1.0/storage-pools/" + Pool + "/volumes/image/" + fingerprint
	if found, err := p.API.Get(ctx, volumePath, nil); err != nil || !found {
		// Incus itself deletes an image dataset it holds no volume for.
		return false, err
	}
	image := dataset + "/images/" + fingerprint
	has, err := p.ZFS.Exists(ctx, image)
	if err != nil {
		return false, err
	}
	if has {
		if complete, err := p.ZFS.Exists(ctx, image+"@"+readonlySnapshot); err != nil || complete {
			return false, err
		}
	}
	if err := p.API.Do(ctx, "DELETE", volumePath, nil); err != nil {
		return false, fmt.Errorf("delete the half-made volume of image %s: %w", fingerprint, err)
	}
	return true, nil
}

// createInstance creates the container. When that fails and the image's volume turns out half-made, it deletes the
// volume and tries once more. The check runs only after a failed create, never while Incus may still be unpacking
// the image for a create that is under way (its volume then looks just the same).
func (p Parts) createInstance(ctx context.Context, spec Spec) error {
	err := p.API.Do(ctx, "POST", "/1.0/instances", spec.body())
	if err == nil {
		return nil
	}
	if !strings.Contains(err.Error(), "@"+readonlySnapshot) && !strings.Contains(err.Error(), recordExists) {
		// Only a clone from the missing snapshot, or a record without its dataset, is this; a create that timed out
		// may still be unpacking.
		return fmt.Errorf("create %s: %w", spec.Name, err)
	}
	if repaired, repairErr := p.RepairImageVolume(ctx, spec.Fingerprint); repairErr != nil {
		return fmt.Errorf("create %s: %w (and its image volume could not be checked: %v)", spec.Name, err, repairErr)
	} else if !repaired {
		return fmt.Errorf("create %s: %w", spec.Name, err)
	}
	if err := p.API.Do(ctx, "POST", "/1.0/instances", spec.body()); err != nil {
		return fmt.Errorf("create %s after repairing its half-made image volume: %w", spec.Name, err)
	}
	return nil
}
