package corepart

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

type volumeAPI struct {
	zfs     datasets // the pool's datasets: a create fails without the image's @readonly, and makes it
	driver  string
	volumes map[string]bool // image volumes Incus records, by fingerprint
	deleted []string
	created []string
	renamed []string
}

func (a *volumeAPI) Get(_ context.Context, path string, into any) (bool, error) {
	var value any
	switch {
	case path == "/1.0/storage-pools/"+Pool:
		value = map[string]any{"driver": a.driver, "config": map[string]string{"zfs.pool_name": "default/incus"}}
	case strings.HasPrefix(path, "/1.0/storage-pools/"+Pool+"/volumes/image/"):
		if !a.volumes[strings.TrimPrefix(path, "/1.0/storage-pools/"+Pool+"/volumes/image/")] {
			return false, nil
		}
		value = map[string]any{}
	case strings.HasPrefix(path, "/1.0/instances/"):
		name := strings.TrimPrefix(path, "/1.0/instances/")
		found := false
		for _, created := range a.created {
			found = found || created == name
		}
		if !found {
			return false, nil
		}
		value = map[string]any{"name": name, "status": "Running"}
	default:
		return false, fmt.Errorf("GET %s", path)
	}
	if into != nil {
		raw, _ := json.Marshal(value)
		return true, json.Unmarshal(raw, into)
	}
	return true, nil
}

func (a *volumeAPI) Do(_ context.Context, method, path string, body any) error {
	switch {
	case method == "DELETE" && strings.HasPrefix(path, "/1.0/storage-pools/"+Pool+"/volumes/image/"):
		fingerprint := strings.TrimPrefix(path, "/1.0/storage-pools/"+Pool+"/volumes/image/")
		delete(a.volumes, fingerprint)
		delete(a.zfs, "default/incus/images/"+fingerprint)
		a.deleted = append(a.deleted, fingerprint)
	case method == "POST" && path == "/1.0/instances":
		fingerprint := body.(map[string]any)["source"].(map[string]string)["fingerprint"]
		image := "default/incus/images/" + fingerprint
		if fingerprint == "slow" {
			return fmt.Errorf("incus POST /1.0/instances: the operation is still running")
		}
		if a.zfs != nil && a.volumes[fingerprint] && !a.zfs[image] {
			return fmt.Errorf("incus POST /1.0/instances: Failed creating instance from image: Error inserting volume %q for project \"default\" in pool \"default\" of type \"images\" into database: Storage volume record already exists", fingerprint)
		}
		if a.zfs != nil && a.zfs[image] && !a.zfs[image+"@readonly"] {
			return fmt.Errorf("zfs clone %s@readonly: dataset does not exist", image)
		}
		if a.zfs != nil {
			a.volumes[fingerprint], a.zfs[image], a.zfs[image+"@readonly"] = true, true, true
		}
		a.created = append(a.created, body.(map[string]any)["name"].(string))
	case method == "PUT" && strings.HasSuffix(path, "/state"):
	case method == "PUT" && strings.HasPrefix(path, "/1.0/instances/"): // holding the old one: its NIC and autostart
	case method == "POST" && strings.HasPrefix(path, "/1.0/instances/"):
		name := body.(map[string]string)["name"]
		for i, created := range a.created {
			if created == strings.TrimPrefix(path, "/1.0/instances/") {
				a.created[i] = name
			}
		}
		a.renamed = append(a.renamed, name)
	default:
		return fmt.Errorf("%s %s", method, path)
	}
	return nil
}

type datasets map[string]bool

func (d datasets) Exists(_ context.Context, name string) (bool, error) { return d[name], nil }

func TestRepairImageVolumeDeletesOnlyAHalfMadeVolume(t *testing.T) {
	const fp = "29681c9bbf7e"
	image := "default/incus/images/" + fp
	for _, tc := range []struct {
		name     string
		driver   string
		recorded bool
		zfs      datasets
		repaired bool
	}{
		{"complete volume", "zfs", true, datasets{image: true, image + "@readonly": true}, false},
		{"cut before the snapshot", "zfs", true, datasets{image: true}, true},
		{"no volume recorded", "zfs", false, datasets{image: true}, false},
		{"cut before the dataset", "zfs", true, datasets{}, true},
		{"nothing recorded, nothing there", "zfs", false, datasets{}, false},
		{"another driver", "dir", true, datasets{image: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := &volumeAPI{driver: tc.driver, volumes: map[string]bool{fp: tc.recorded}}
			repaired, err := Parts{API: api, ZFS: tc.zfs}.RepairImageVolume(context.Background(), fp)
			if err != nil {
				t.Fatal(err)
			}
			if repaired != tc.repaired || (len(api.deleted) == 1) != tc.repaired {
				t.Fatalf("repaired %v, deleted %v; want %v", repaired, api.deleted, tc.repaired)
			}
		})
	}
	// Without a ZFS to ask, nothing is looked at.
	if repaired, err := (Parts{API: &volumeAPI{}}).RepairImageVolume(context.Background(), fp); repaired || err != nil {
		t.Fatalf("no ZFS: %v %v", repaired, err)
	}
}

type failingZFS struct{}

func (failingZFS) Exists(context.Context, string) (bool, error) {
	return false, fmt.Errorf("zfs is gone")
}

func TestCreateRepairsAHalfMadeImageVolumeAndTriesAgain(t *testing.T) {
	const fp = "29681c9bbf7e"
	image := "default/incus/images/" + fp
	spec := Spec{Name: Control, Fingerprint: fp, IP: "10.0.0.2", Command: "/start"}

	// A complete volume: one create, nothing looked at or deleted.
	zfs := datasets{image: true, image + "@readonly": true}
	api := &volumeAPI{driver: "zfs", volumes: map[string]bool{fp: true}, zfs: zfs}
	if err := (Parts{API: api, ZFS: failingZFS{}}).CreateStopped(context.Background(), spec); err != nil {
		t.Fatalf("complete volume: %v (the check must not run before a create)", err)
	}

	// Cut short before its snapshot: the create fails, the volume is deleted, the second create makes it.
	zfs = datasets{image: true}
	api = &volumeAPI{driver: "zfs", volumes: map[string]bool{fp: true}, zfs: zfs}
	if err := (Parts{API: api, ZFS: zfs}).CreateStopped(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	if len(api.deleted) != 1 || len(api.created) != 1 || !zfs[image+"@readonly"] {
		t.Fatalf("deleted %v, created %v, datasets %v", api.deleted, api.created, zfs)
	}

	// Cut even before the dataset: Incus has a record of the volume and nothing of it. The same way out.
	zfs = datasets{}
	api = &volumeAPI{driver: "zfs", volumes: map[string]bool{fp: true}, zfs: zfs}
	if err := (Parts{API: api, ZFS: zfs}).CreateStopped(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	if len(api.deleted) != 1 || len(api.created) != 1 || !zfs[image+"@readonly"] {
		t.Fatalf("no dataset: deleted %v, created %v, datasets %v", api.deleted, api.created, zfs)
	}

	// The same through Replace, which makes the new container in place of the old one (kept as -previous).
	zfs = datasets{image: true}
	api = &volumeAPI{driver: "zfs", volumes: map[string]bool{fp: true}, zfs: zfs, created: []string{Control}}
	if err := (Parts{API: api, ZFS: zfs}).Replace(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	if len(api.deleted) != 1 || len(api.renamed) != 1 || len(api.created) != 2 {
		t.Fatalf("replace: deleted %v, renamed %v, created %v", api.deleted, api.renamed, api.created)
	}

	// Another create error is left alone: the volume may still be being made.
	api = &volumeAPI{driver: "zfs", volumes: map[string]bool{"slow": true}}
	slow := datasets{"default/incus/images/slow": true}
	if err := (Parts{API: api, ZFS: slow}).createInstance(context.Background(), Spec{Name: "x", Fingerprint: "slow"}); err == nil || len(api.deleted) != 0 {
		t.Fatalf("other error: %v, deleted %v", err, api.deleted)
	}

	// A check that cannot run leaves the create's own error, with the reason added.
	api = &volumeAPI{driver: "zfs", volumes: map[string]bool{fp: true}, zfs: datasets{image: true}}
	err := (Parts{API: api, ZFS: failingZFS{}}).CreateStopped(context.Background(), spec)
	if err == nil || !strings.Contains(err.Error(), "@readonly") || !strings.Contains(err.Error(), "zfs is gone") || len(api.deleted) != 0 {
		t.Fatalf("failing check: %v, deleted %v", err, api.deleted)
	}
}
