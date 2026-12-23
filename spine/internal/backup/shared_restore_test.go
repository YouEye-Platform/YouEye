package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeSharedIncus keeps volumes (their contents and config), instances and their disk devices as files in
// $FAKE_STATE, answers `incus query` from them, and fails a command once when a fail-<what> file is there. A volume's
// snapshots are snaps-<volume>; a rename or delete fails "busy" while $FAKE_STATE/mounts (a mountinfo) has one of its
// snapshots mounted, as ZFS does.
const fakeSharedIncus = `echo "$*" >> "$FAKE_STATE/log"
S="$FAKE_STATE"
fail() { if [ -e "$S/fail-$1" ]; then rm "$S/fail-$1"; echo "Error: refused" >&2; exit 1; fi; }
busy() { if [ -e "$S/mounts" ] && grep -q "/default/$1/" "$S/mounts"; then echo "Error: dataset is busy" >&2; exit 1; fi; }
case "$1" in
query)
	case "$2" in
	/1.0/storage-pools) printf '["/1.0/storage-pools/default"]\n'; exit 0 ;;
	/1.0/storage-pools/*/volumes/custom/*)
		v="${2##*/}"
		[ -e "$S/vol-$v" ] || { echo "Error: Storage volume not found" >&2; exit 1; }
		printf '{"config":{'; sep=""
		for f in "$S"/cfg-"$v"--*; do [ -e "$f" ] || continue; printf '%s"%s":"%s"' "$sep" "${f##*--}" "$(cat "$f")"; sep=","; done
		printf '},"used_by":['; sep=""
		for f in "$S"/dev-*; do
			[ -e "$f" ] || continue
			c="$(cat "$f")"; [ "${c%%/*}" = "$v" ] || continue
			i="${f#"$S"/dev-}"; printf '%s"/1.0/instances/%s"' "$sep" "${i%%--*}"; sep=","
		done
		for f in "$S"/snap-*; do [ -e "$f" ] && [ "$(cat "$f")" = "$v" ] && printf '%s"/1.0/instances/%s/snapshots/s0"' "$sep" "${f#"$S"/snap-}" && sep=","; done
		printf ']}\n'; exit 0 ;;
	/1.0/instances/*)
		i="${2##*/}"
		[ -e "$S/inst-$i" ] || { echo "Error: Instance not found" >&2; exit 1; }
		printf '{"status":"%s","devices":{' "$(cat "$S/inst-$i")"; sep=""
		for f in "$S"/dev-"$i"--*; do
			[ -e "$f" ] || continue
			printf '%s"%s":{"type":"disk","pool":"default","path":"/data","source":"%s"}' "$sep" "${f##*--}" "$(cat "$f")"; sep=","
		done
		printf '}}\n'; exit 0 ;;
	esac ;;
storage)
	case "$2 $3" in
	"show "*) exit 0 ;;
	"volume list")
		printf '['; sep=""
		for f in "$S"/vol-*; do [ -e "$f" ] && printf '%s{"name":"%s","type":"custom"}' "$sep" "${f#"$S"/vol-}" && sep=","; done
		printf ']\n'; exit 0 ;;
	"volume show") [ -e "$S/vol-$5" ] && exit 0; echo "Error: Storage volume not found" >&2; exit 1 ;;
	"volume import")
		fail import
		echo backup > "$S/vol-$6"
		echo shared > "$S/cfg-$6--user.youeye.kind"
		echo media > "$S/cfg-$6--user.youeye.storage_group"
		echo 00000000-0000-0000-0000-00000000000f > "$S/cfg-$6--user.youeye.share_id"
		echo 1 > "$S/cfg-$6--user.youeye.household_access"
		exit 0 ;;
	"volume set") echo "${6#*=}" > "$S/cfg-$5--${6%%=*}"; exit 0 ;;
	"volume unset") rm -f "$S/cfg-$5--$6"; exit 0 ;;
	"volume rename")
		case "$5" in ye-restore-*) fail rename-import ;; ye-replaced-*) fail rename-replaced ;; *) fail "rename-$5" ;; esac
		busy "$5"
		[ -e "$S/vol-$6" ] && { echo "Error: already exists" >&2; exit 1; }
		[ -e "$S/vol-$5" ] || { echo "Error: Storage volume not found" >&2; exit 1; }
		mv "$S/vol-$5" "$S/vol-$6"
		for f in "$S"/cfg-"$5"--*; do [ -e "$f" ] && mv "$f" "$S/cfg-$6--${f##*--}"; done
		[ -e "$S/snaps-$5" ] && mv "$S/snaps-$5" "$S/snaps-$6"
		exit 0 ;;
	"volume delete")
		fail delete
		busy "$5"
		rm "$S/vol-$5" || exit 1; rm -f "$S"/cfg-"$5"--* "$S/snaps-$5"; exit 0 ;;
	esac ;;
config)
	case "$3" in
	remove) [ -e "$S/dev-$4--$5" ] || exit 1; rm "$S/dev-$4--$5"; exit 0 ;;
	add)
		fail add
		[ -e "$S/dev-$4--$5" ] && { echo "Error: device exists" >&2; exit 1; }
		for a in "$@"; do case "$a" in source=*) echo "${a#source=}" > "$S/dev-$4--$5" ;; esac; done
		exit 0 ;;
	esac ;;
esac
exit 1
`

const (
	testShareID = "11111111-1111-4111-8111-111111111111"
	testOwnerID = "22222222-2222-4222-8222-222222222222"
	liveShareID = "33333333-3333-4333-8333-333333333333"
)

// sharedRestoreBox is a box with the live ye-shared-media, mounted by two stopped apps, and a staging dir with the
// backup's copy (from an older app archive: its pool is another one).
func sharedRestoreBox(t *testing.T) (state string, request SharedFolderRestoreRequest) {
	t.Helper()
	tempBackupTree(t)
	state = fakeCommand(t, "incus", fakeSharedIncus)
	files := map[string]string{
		"vol-ye-shared-media":                            "live",
		"cfg-ye-shared-media--user.youeye.kind":          "shared",
		"cfg-ye-shared-media--user.youeye.storage_group": "media",
		"cfg-ye-shared-media--user.youeye.share_id":      liveShareID,
		"inst-app-jellyfin":                              "Stopped",
		"inst-app-qbittorrent":                           "Stopped",
		"dev-app-jellyfin--media":                        "ye-shared-media",
		"dev-app-qbittorrent--downloads":                 "ye-shared-media",
	}
	for name, content := range files {
		writeTestFile(t, filepath.Join(state, name), content+"\n")
	}
	staging := filepath.Join(backupStagingRoot, "restore", "shared-media")
	writeTestFile(t, filepath.Join(staging, "incus", "volumes", "old", "ye-shared-media.tar.gz"), "archive")
	writeTestFile(t, filepath.Join(staging, "incus", "recovery.json"), `{"schema":"youeye.backup.incus.v1","runtimes":[],"volumes":[
		{"pool":"old","name":"app-qbittorrent-config","file":"incus/volumes/old/app-qbittorrent-config.tar.gz"},
		{"pool":"old","name":"ye-shared-media","file":"incus/volumes/old/ye-shared-media.tar.gz"}]}`)
	return state, SharedFolderRestoreRequest{StagingDir: staging, Pool: "default", Group: "media", ShareID: testShareID, DataOwnerID: testOwnerID}
}

func readState(t *testing.T, state, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(state, name))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return strings.TrimSpace(string(raw))
}

func volumesIn(t *testing.T, state string) []string {
	t.Helper()
	found, _ := filepath.Glob(filepath.Join(state, "vol-*"))
	names := []string{}
	for _, file := range found {
		names = append(names, strings.TrimPrefix(filepath.Base(file), "vol-"))
	}
	return names
}

// The backup's copy takes the live folder's name with the box's share identity, the apps get their devices back,
// and the live folder is deleted only after that.
func TestRestoreSharedFolderSwapsTheCopyIn(t *testing.T) {
	state, request := sharedRestoreBox(t)
	result, err := RestoreSharedFolder(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Replaced || result.Leftover != "" || strings.Join(result.Instances, ",") != "app-jellyfin,app-qbittorrent" {
		t.Fatalf("result = %#v", result)
	}
	if _, err := os.Stat(sharedRestoreJournalPath("media")); !os.IsNotExist(err) {
		t.Fatalf("a finished swap leaves no record: %v", err)
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || volumes[0] != "ye-shared-media" || readState(t, state, "vol-ye-shared-media") != "backup" {
		t.Fatalf("volumes %v; want only the restored ye-shared-media", volumes)
	}
	if readState(t, state, "cfg-ye-shared-media--user.youeye.share_id") != testShareID ||
		readState(t, state, "cfg-ye-shared-media--user.youeye.data_owner_id") != testOwnerID {
		t.Fatal("the restored folder must carry the box's share identity, not the backup's")
	}
	for _, device := range []string{"dev-app-jellyfin--media", "dev-app-qbittorrent--downloads"} {
		if readState(t, state, device) != "ye-shared-media" {
			t.Fatalf("%s was not put back", device)
		}
	}
	lines := loggedLines(t, state)
	deleted := -1
	for index, line := range lines {
		if strings.HasPrefix(line, "storage volume delete default ye-replaced-") {
			deleted = index
		}
	}
	if deleted < 0 || deleted < indexOfLine(lines, "config device add app-qbittorrent downloads disk path=/data pool=default source=ye-shared-media") {
		t.Fatalf("the live folder must be deleted last: %v", lines)
	}
}

// The backup's household access marker never comes along (the copy may lack the access); access the owner took off
// the live folder stays off.
func TestRestoreSharedFolderHouseholdAccessMarker(t *testing.T) {
	for _, live := range []string{"", "1", "removed"} {
		state, request := sharedRestoreBox(t)
		if live != "" {
			writeTestFile(t, filepath.Join(state, "cfg-ye-shared-media--user.youeye.household_access"), live+"\n")
		}
		if _, err := RestoreSharedFolder(context.Background(), request); err != nil {
			t.Fatal(err)
		}
		marker := filepath.Join(state, "cfg-ye-shared-media--user.youeye.household_access")
		if live == "removed" {
			if readState(t, state, "cfg-ye-shared-media--user.youeye.household_access") != "removed" {
				t.Fatal("household access taken off came back with the restore")
			}
		} else if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("live %q: the restored folder keeps a household access marker", live)
		}
	}
}

// An import that fails changes nothing live: the folder, its identity and the apps' devices stay as they were,
// and no imported copy is left.
func TestRestoreSharedFolderKeepsTheLiveFolderWhenTheImportFails(t *testing.T) {
	state, request := sharedRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "fail-import"), "")
	if _, err := RestoreSharedFolder(context.Background(), request); err == nil {
		t.Fatal("a failed import must be an error")
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-ye-shared-media") != "live" ||
		readState(t, state, "cfg-ye-shared-media--user.youeye.share_id") != liveShareID {
		t.Fatalf("volumes %v; the live folder must stay as it was", volumes)
	}
	for _, line := range loggedLines(t, state) {
		if strings.HasPrefix(line, "config device") || strings.HasPrefix(line, "storage volume rename") {
			t.Fatalf("a failed import must not touch the live folder or the apps: %s", line)
		}
	}
}

// A failure after the swap puts the live folder back under its name with the apps' devices, and deletes the copy.
func TestRestoreSharedFolderPutsTheLiveFolderBackWhenTheSwapFails(t *testing.T) {
	for _, failure := range []string{"fail-add", "fail-rename-import", "fail-rename-ye-shared-media"} {
		t.Run(failure, func(t *testing.T) {
			state, request := sharedRestoreBox(t)
			writeTestFile(t, filepath.Join(state, failure), "")
			if _, err := RestoreSharedFolder(context.Background(), request); err == nil || strings.Contains(err.Error(), "kept as") {
				t.Fatalf("error = %v, want a failure that put everything back", err)
			}
			if stateHas(state, failure) {
				t.Fatalf("%s never happened", failure)
			}
			if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-ye-shared-media") != "live" ||
				readState(t, state, "cfg-ye-shared-media--user.youeye.share_id") != liveShareID {
				t.Fatalf("volumes %v; the live folder must be back", volumes)
			}
			for _, device := range []string{"dev-app-jellyfin--media", "dev-app-qbittorrent--downloads"} {
				if readState(t, state, device) != "ye-shared-media" {
					t.Fatalf("%s was not put back", device)
				}
			}
		})
	}
}

// Nothing changes while an app on the folder still runs, or when the backup holds no copy of it.
func TestRestoreSharedFolderRefusesBeforeChangingAnything(t *testing.T) {
	state, request := sharedRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "inst-app-jellyfin"), "Running\n")
	if _, err := RestoreSharedFolder(context.Background(), request); err == nil || !strings.Contains(err.Error(), "app-jellyfin still runs") {
		t.Fatalf("error = %v", err)
	}
	writeTestFile(t, filepath.Join(state, "inst-app-jellyfin"), "Stopped\n")
	request.Group = "photos"
	if _, err := RestoreSharedFolder(context.Background(), request); err == nil || !strings.Contains(err.Error(), "no copy") {
		t.Fatalf("error = %v", err)
	}
	for _, bad := range []SharedFolderRestoreRequest{
		{StagingDir: "/tmp", Pool: "default", Group: "media"},
		{StagingDir: request.StagingDir, Pool: "default", Group: "../media"},
		{StagingDir: request.StagingDir, Pool: "default", Group: "media", ShareID: "x"},
	} {
		if _, err := RestoreSharedFolder(context.Background(), bad); err == nil {
			t.Fatalf("%#v must be refused", bad)
		}
	}
	for _, line := range loggedLines(t, state) {
		if !strings.HasPrefix(line, "query") && !strings.HasPrefix(line, "storage show") {
			t.Fatalf("a refused restore ran %s", line)
		}
	}
}

// With no live folder (deleted since), the copy simply becomes it; an instance snapshot naming the folder is no
// reason to refuse.
func TestRestoreSharedFolderWithoutALiveFolder(t *testing.T) {
	state, request := sharedRestoreBox(t)
	for _, name := range []string{"vol-ye-shared-media", "cfg-ye-shared-media--user.youeye.kind", "cfg-ye-shared-media--user.youeye.storage_group",
		"cfg-ye-shared-media--user.youeye.share_id", "dev-app-jellyfin--media", "dev-app-qbittorrent--downloads"} {
		if err := os.Remove(filepath.Join(state, name)); err != nil {
			t.Fatal(err)
		}
	}
	request.ShareID, request.DataOwnerID = "", ""
	result, err := RestoreSharedFolder(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if result.Replaced || len(result.Instances) != 0 || readState(t, state, "vol-ye-shared-media") != "backup" {
		t.Fatalf("result = %#v", result)
	}
	if _, err := os.Stat(filepath.Join(state, "cfg-ye-shared-media--user.youeye.share_id")); !os.IsNotExist(err) {
		t.Fatal("without the box's identity the backup's must be dropped")
	}

	state, request = sharedRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "snap-app-jellyfin"), "ye-shared-media\n")
	if _, err := RestoreSharedFolder(context.Background(), request); err != nil {
		t.Fatalf("a snapshot naming the folder: %v", err)
	}
}

// A rollback that cannot put the live folder back says where its files are and keeps the record; the next run puts
// the folder and the apps' devices back before anything else.
func TestRestoreSharedFolderKeepsARecordWhenTheUndoingStops(t *testing.T) {
	state, request := sharedRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "fail-add"), "")
	writeTestFile(t, filepath.Join(state, "fail-rename-replaced"), "")
	_, err := RestoreSharedFolder(context.Background(), request)
	var kept *SharedFolderKeptError
	if !errors.As(err, &kept) || !strings.Contains(err.Error(), "kept whole as ye-replaced-") {
		t.Fatalf("error = %v, want the live folder kept", err)
	}
	if readState(t, state, "vol-"+kept.Replaced) != "live" || stateHas(state, "vol-ye-shared-media") {
		t.Fatalf("volumes %v", volumesIn(t, state))
	}
	if _, err := os.Stat(sharedRestoreJournalPath("media")); err != nil {
		t.Fatalf("the record must stay: %v", err)
	}
	if err := RecoverSharedFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	assertLiveFolderBack(t, state)
}

// A Spine that stopped after the live folder was moved aside: the next start undoes the swap.
func TestRecoverSharedFolderRestoresUndoesAnUnfinishedSwap(t *testing.T) {
	state, _ := sharedRestoreBox(t)
	for _, name := range []string{"vol-ye-shared-media", "cfg-ye-shared-media--user.youeye.kind", "cfg-ye-shared-media--user.youeye.storage_group",
		"cfg-ye-shared-media--user.youeye.share_id"} {
		if err := os.Rename(filepath.Join(state, name), filepath.Join(state, strings.Replace(name, "ye-shared-media", "ye-replaced-0123456789abcdef", 1))); err != nil {
			t.Fatal(err)
		}
	}
	writeTestFile(t, filepath.Join(state, "vol-ye-shared-media"), "backup\n") // the copy took the name, never read back
	writeTestFile(t, filepath.Join(state, "dev-app-jellyfin--media"), "ye-shared-media\n")
	if err := os.Remove(filepath.Join(state, "dev-app-qbittorrent--downloads")); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(state, "vol-ye-restore-00000000000000aa"), "parked\n")
	if err := writeSharedRestoreJournal(sharedRestoreJournal{Pool: "default", Group: "media", Replaced: "ye-replaced-0123456789abcdef",
		Temporary: "ye-restore-00000000000000aa", Devices: recordedDevices()}); err != nil {
		t.Fatal(err)
	}
	if err := RecoverSharedFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	assertLiveFolderBack(t, state)
}

// A Spine that stopped after the restored copy read back: the next start finishes the swap.
func TestRecoverSharedFolderRestoresFinishesAPlacedSwap(t *testing.T) {
	state, _ := sharedRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "vol-ye-replaced-0123456789abcdef"), "live\n")
	writeTestFile(t, filepath.Join(state, "vol-ye-shared-media"), "backup\n")
	if err := os.Remove(filepath.Join(state, "dev-app-qbittorrent--downloads")); err != nil {
		t.Fatal(err)
	}
	if err := writeSharedRestoreJournal(sharedRestoreJournal{Pool: "default", Group: "media", Replaced: "ye-replaced-0123456789abcdef",
		Devices: recordedDevices(), Placed: true}); err != nil {
		t.Fatal(err)
	}
	if err := RecoverSharedFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-ye-shared-media") != "backup" ||
		readState(t, state, "dev-app-qbittorrent--downloads") != "ye-shared-media" {
		t.Fatalf("volumes %v", volumes)
	}
	if _, err := os.Stat(sharedRestoreJournalPath("media")); !os.IsNotExist(err) {
		t.Fatalf("the record must be gone: %v", err)
	}
}

// folderMounts are the disk devices of apps that mount one folder in the shared folder's volume each (Incus: "source"
// is the volume, then the folder in it): on their own, and beside whole mounts, also on the same app.
var folderMounts = map[string]map[string]string{
	"folders alone": {
		"dev-app-jellyfin--movies": "ye-shared-media/media/movies",
		"dev-app-jellyfin--tv":     "ye-shared-media/media/tv",
	},
	"beside whole mounts": {
		"dev-app-jellyfin--media":        "ye-shared-media",
		"dev-app-jellyfin--movies":       "ye-shared-media/media/movies",
		"dev-app-qbittorrent--downloads": "ye-shared-media",
	},
}

// mountFolders gives the box these devices only, and returns them as a swap's record keeps them.
func mountFolders(t *testing.T, state string, devices map[string]string) []sharedDevice {
	t.Helper()
	old, _ := filepath.Glob(filepath.Join(state, "dev-*"))
	for _, file := range old {
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	recorded := []sharedDevice{}
	for name, source := range devices {
		writeTestFile(t, filepath.Join(state, name), source+"\n")
		instance, device, _ := strings.Cut(strings.TrimPrefix(name, "dev-"), "--")
		recorded = append(recorded, sharedDevice{Instance: instance, Name: device,
			Config: map[string]string{"type": "disk", "pool": "default", "path": "/data", "source": source}})
	}
	return recorded
}

func assertDevices(t *testing.T, state string, devices map[string]string) {
	t.Helper()
	found, _ := filepath.Glob(filepath.Join(state, "dev-*"))
	if len(found) != len(devices) {
		t.Fatalf("devices %v, want %v", found, devices)
	}
	for name, source := range devices {
		if got := readState(t, state, name); got != source {
			t.Fatalf("%s mounts %s, want %s", name, got, source)
		}
	}
}

// An app that mounts single folders of the shared folder is taken off and gets each folder back, as a whole mount is.
func TestRestoreSharedFolderWithAppsOnSingleFolders(t *testing.T) {
	for name, devices := range folderMounts {
		t.Run(name, func(t *testing.T) {
			state, request := sharedRestoreBox(t)
			mountFolders(t, state, devices)
			result, err := RestoreSharedFolder(context.Background(), request)
			if err != nil {
				t.Fatal(err)
			}
			if !result.Replaced || result.Leftover != "" || readState(t, state, "vol-ye-shared-media") != "backup" || len(volumesIn(t, state)) != 1 {
				t.Fatalf("result = %#v, volumes %v", result, volumesIn(t, state))
			}
			assertDevices(t, state, devices)
			lines := loggedLines(t, state)
			for device := range devices {
				instance, name, _ := strings.Cut(strings.TrimPrefix(device, "dev-"), "--")
				if indexOfLine(lines, "config device remove "+instance+" "+name) < 0 {
					t.Fatalf("%s stayed on during the swap: %v", device, lines)
				}
			}
		})
	}
}

// The same apps when the swap fails, and when Spine stopped in the middle of one: undone or finished with each folder.
func TestSharedFolderSwapPutsSingleFoldersBack(t *testing.T) {
	for name, devices := range folderMounts {
		t.Run(name+", a failed swap", func(t *testing.T) {
			for _, failure := range []string{"fail-add", "fail-rename-import"} {
				state, request := sharedRestoreBox(t)
				mountFolders(t, state, devices)
				writeTestFile(t, filepath.Join(state, failure), "")
				if _, err := RestoreSharedFolder(context.Background(), request); err == nil || strings.Contains(err.Error(), "kept") || stateHas(state, failure) {
					t.Fatalf("%s: error = %v, want a failure that put everything back", failure, err)
				}
				if readState(t, state, "vol-ye-shared-media") != "live" || len(volumesIn(t, state)) != 1 {
					t.Fatalf("%s: volumes %v; the live folder must be back", failure, volumesIn(t, state))
				}
				assertDevices(t, state, devices)
			}
		})
		// Stopped with every device on, and with one of them still off.
		for _, off := range []bool{false, true} {
			interrupted := func(t *testing.T, placed bool) string {
				state, _ := sharedRestoreBox(t)
				recorded := mountFolders(t, state, devices)
				if off {
					if err := os.Remove(filepath.Join(state, "dev-app-jellyfin--movies")); err != nil {
						t.Fatal(err)
					}
				}
				writeTestFile(t, filepath.Join(state, "vol-ye-replaced-0123456789abcdef"), "live\n")
				writeTestFile(t, filepath.Join(state, "vol-ye-shared-media"), "backup\n")
				if err := writeSharedRestoreJournal(sharedRestoreJournal{Pool: "default", Group: "media", Replaced: "ye-replaced-0123456789abcdef",
					Devices: recorded, Placed: placed}); err != nil {
					t.Fatal(err)
				}
				if err := RecoverSharedFolderRestores(context.Background()); err != nil {
					t.Fatal(err)
				}
				assertDevices(t, state, devices)
				if _, err := os.Stat(sharedRestoreJournalPath("media")); !os.IsNotExist(err) || len(volumesIn(t, state)) != 1 {
					t.Fatalf("volumes %v, record %v; the swap must be settled", volumesIn(t, state), err)
				}
				return state
			}
			t.Run(fmt.Sprintf("%s, an interrupted swap undone (one off: %v)", name, off), func(t *testing.T) {
				state := interrupted(t, false)
				if readState(t, state, "vol-ye-shared-media") != "live" {
					t.Fatal("the live folder must be back")
				}
				// The copy that never read back is only renamed away once no app mounts it.
				for device := range devices {
					if off && device == "dev-app-jellyfin--movies" {
						continue
					}
					instance, name, _ := strings.Cut(strings.TrimPrefix(device, "dev-"), "--")
					if indexOfLine(loggedLines(t, state), "config device remove "+instance+" "+name) < 0 {
						t.Fatalf("%s stayed on the copy that goes", device)
					}
				}
			})
			t.Run(fmt.Sprintf("%s, a placed swap finished (one off: %v)", name, off), func(t *testing.T) {
				if state := interrupted(t, true); readState(t, state, "vol-ye-shared-media") != "backup" {
					t.Fatal("the restored folder must stay")
				}
			})
		}
	}
}

func recordedDevices() []sharedDevice {
	return []sharedDevice{
		{Instance: "app-jellyfin", Name: "media", Config: map[string]string{"type": "disk", "pool": "default", "path": "/data", "source": "ye-shared-media"}},
		{Instance: "app-qbittorrent", Name: "downloads", Config: map[string]string{"type": "disk", "pool": "default", "path": "/data", "source": "ye-shared-media"}},
	}
}

func assertLiveFolderBack(t *testing.T, state string) {
	t.Helper()
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-ye-shared-media") != "live" ||
		readState(t, state, "cfg-ye-shared-media--user.youeye.share_id") != liveShareID {
		t.Fatalf("volumes %v; the live folder must be back", volumes)
	}
	for _, device := range []string{"dev-app-jellyfin--media", "dev-app-qbittorrent--downloads"} {
		if readState(t, state, device) != "ye-shared-media" {
			t.Fatalf("%s was not put back", device)
		}
	}
	if _, err := os.Stat(sharedRestoreJournalPath("media")); !os.IsNotExist(err) {
		t.Fatalf("the record must be gone: %v", err)
	}
}
