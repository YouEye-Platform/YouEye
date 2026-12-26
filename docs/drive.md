# Drive

Drive puts the household's files on the box where computers and phones can open them: each person's **Home** (their
own folder, with a limit), the **Library** (the household's folders that apps use: Movies, Music, Downloads, …, each
with who sees it and who may change it), and **Shared with me** (what other people at home share from their Homes).
Computers and phones reach all of it through [one connection](#the-one-connection) named after the box, over SMB
(Finder, File Explorer, the Files app, Linux file managers) or WebDAV. Each device signs in with its own **device
password**, so one lost laptop is removed without touching the others. Apps that declare it (`drive:` in their
manifest) also show each person their **own files in the app** (their Nextcloud files, Immich albums, Paperless-ngx
documents) as a folder per app under **Apps**, read in the app with the person's own key
([Apps' own files](#apps-own-files)).

In a browser, Drive has its own pages at `https://drive.<domain>` ([Drive's pages](#drives-pages)): Home, Shared with
me, Recent, Starred, Apps and the Library, a [search](#search-recent-and-starred) across all of them, [sharing](#sharing-from-a-home) from Home, uploads, the trash and **Connect your
computer**, under the same header and phone bar as the native apps, and they install on a phone or computer like the
dashboard. Drive is in the app drawer, All apps and their search for everyone who may use it, and the dashboard has a
Drive widget with the space used ([The home](home.md#the-widget-gallery)). Admins set each person's space and who sees
each Library folder in **Settings → Drive**; device passwords are also in Settings → Keys and access.

## Pieces

| Piece | Where | Source |
|---|---|---|
| `youeye-drive` container | Incus, static address `.20` on `incusbr0` ([Architecture](architecture.md)) | made and kept by the Control Panel: `control-panel/src/lib/drive/` |
| Drive service | inside `youeye-drive`: `youeye-api drive` (Samba's `smbd`, WebDAV, the device store, the control API) | `api/internal/drive/` |
| Home folders | Incus custom volumes `ye-home-<person>`: new ones on the `default` pool, existing ones on any storage location for apps | `control-panel/src/lib/drive/homes.ts` |
| The Library's folders | places in the `ye-shared-<space>` volumes ([household folders](market.md#household-folders)); who sees each: `control-panel/src/lib/drive/config.ts`, `settings.ts` | `api/internal/drive/roots.go` |
| The one SMB share and its views | a folder of its own for each device login, made of bind mounts | `api/internal/drive/boxshare.go`, `views.go`, `names.go`, `samba.go` |
| Sharing from a Home | records in `shares.json`, a mark on each shared item | `api/internal/drive/shares.go`, `with_me.go`, `with_me_fuse.go` (SMB), `saves.go`, `web_shares.go` |
| Shared folders | the existing `ye-shared-<group>` volumes ([Market](market.md)) | `control-panel/src/lib/market/storage.ts` |
| Device passwords | Drive's own store (`devices.json`) | `api/internal/drive/store.go`, `secret.go` |
| Apps' own files | read in each app by the Drive service; the person's key from the Control Panel's door | `api/internal/drive/apps*.go`; the door: `control-panel/src/lib/drive/door.ts`, `app-files.ts` |
| Settings → Keys and access → Drive passwords | the Control Panel | `control-panel/src/components/keys-access/drive-passwords-section.tsx` |
| Open with | the Drive service: tokens and links on the pages' port, WOPI on port 8093 | `api/internal/drive/open*.go`, `wopi.go`, `discovery.go`, `handlers.go`; the list of apps: `control-panel/src/lib/drive/handlers.ts` |
| Drive's pages | `https://drive.<domain>`, served by the Drive service on port 8092 | `api/internal/drive/web*.go`, `trash.go`; the pages: `control-panel/drive-web/` |
| Settings → Drive (admins) | the Control Panel | `control-panel/src/components/settings-shell/drive-client.tsx` |
| Dashboard widget | the dashboard | `ui/src/components/widgets/drive-widget.tsx` |
| Drive in the app drawer (`platform-drive`) | the dashboard | `ui/src/lib/db/queries/apps.ts`, `ui/src/lib/apps/drive-app.ts` |
| What the dashboard knows of Drive's pages | the dashboard's database, told by the keeper (`PUT /api/ui-bridge/drive`) | `ui/src/lib/drive-pages.ts`, `control-panel/src/lib/drive/dashboard.ts` |
| Drive's icon | `packages/branding/icons/drive.svg`; its PNGs in `control-panel/public/icons/drive/`, a copy in `ui/public/icons/` | `ui/scripts/render-drive-icons.mjs` |

The container runs from the Control Panel's own image (`volatile.base_image` of `youeye-control`) with the entrypoint
`/opt/app/.youeye-runtime/youeye-api drive`; Samba is in that image. It is a platform container (`boot.autorestart`),
with 512 MiB of memory and a low CPU priority. Near 320 MiB of its own (`GOMEMLIMIT` sets another number) Drive frees
memory more often instead of growing: Samba and the thumbnail workers need the rest.

Drive's children (Samba, the thumbnail workers and their decoder) end with Drive, however it ends, and none holds the
device of Drive's own mounts (`process.go`): the container stops with its last process, and only then does Incus start
it again. That is at once, or about a minute later when a computer has just listed the shares (Samba's helper for that
stays that long).

## How the Control Panel keeps it

`lib/drive/keeper.ts` runs 20 seconds after the Control Panel starts, every 5 minutes (every minute while it is
waiting for something), and 2 seconds after a person or a shared folder changes or an app's install, update or removal
ends. One pass:

1. Nothing while the box is not set up (no people yet, or Spine's `setup_completed` is not true, which a setup
   restore keeps false until its end).
2. While a System update is open (Spine's update status has a transaction that is not complete, or Spine can't say),
   while the platform lifecycle can't be taken (an update is starting, or its record can't be read), or while
   something holds `youeye-drive` (a backup or restore of folders it mounts, through the container maintenance hold,
   taken under Drive's lock once no container work runs): only the config is written again, over the folders mounted now, and a running
   Drive reloads it, so someone removed or disabled loses Drive at once. (At every pass, a reload Drive did not take is a
   problem of that pass and stays owed, `config/drive-settings/reload-owed`, until one works or Drive starts: a change
   of who may see a folder is never only on paper.) Nothing is made, replaced or mounted. An
   update's checkpoint knows the containers there were when it began; a container made in between could be left
   behind by a rollback, so Drive is made only once an update has committed.
3. Every person who may use Drive (enabled and not removed) gets a Home if they have none: the lowest free uid from
   20000 (never one a kept Home or a Home set aside has), and the default limit the admin set (none by default). No
   Home is made for someone whose Home a restore holds under another name (`ye-replaced-…`): Spine puts it back.
4. The container is made when it is missing, and replaced (same folders, same state, same MAC, so its neighbours
   reach it at once) when its image is no longer the Control Panel's, so Drive follows each Control Panel update.
   While the image store does not hold that image (or can't be read), a Drive that is there goes on with the image it
   has, and the pass reports it: replacing deletes the container first.
5. Otherwise its folders are brought in step in two steps: first Drive is told to stop serving what goes (the
   connections of a person removed or a folder deleted end), then the disk devices change, then Drive serves what came.
   A stopped Drive is started.
6. A Home whose person is gone for good and that the admin chose to delete in the removal dialog is deleted, and so
   is the [Time Machine](#time-machine) disk of someone whose removal is final.

An app whose manifest, name, address or people can't be read in a pass (the dashboard's database or YouEye ID
restarting, a busy box after an update) stays in Drive as the config last had it (`lib/drive/installed-apps.ts`): its
folder, its uploads, its network rule and the documents open in it go on. An unread manifest, name or list of people is
a problem of that pass, so the next one comes in a minute.
7. The dashboard is told what Drive's pages are now ([The dashboard and Drive](#the-dashboard-and-drive)), after every
   config written, the narrowed one of step 2 included, so someone removed loses Drive's header and its place in the
   app drawer at once.

Within step 5, once Drive stopped serving what goes, the pass keeps the [older versions](#older-versions): it takes the
snapshots that are due, deletes those that expired, keeps the pool's room, and tells Spine which to mount. So access
taken away never waits for a snapshot; for the same reason the pass lists the shared folders without their sizes.

Every pass runs inside the platform lifecycle (`withPlatformLifecycle`), as every other change of a system container
does, so a System update's checkpoint never sees Drive made, replaced, started or its devices changed while it runs.
The lifecycle is taken first, then Drive's lock (`withDriveLock`), under which every change to Drive (a pass, a
shared folder's delete, an admin's change) runs one at a time. Making or replacing the container and starting it
(steps 4, minutes on a slow disk) runs after the lock is let go, still inside the lifecycle; a short pass under the
lock then settles the folders and deletes the marked Homes (step 6). Meanwhile an admin's change and a person's
removal go on at once; a backup or restore that holds Drive waits for the new container (`holdDrive`); a shared
folder's delete is refused at once with "Drive is being updated; try again in a few minutes" (409; it holds the
platform's admission and must not wait there); another pass only narrows the config, as while Drive is held. A
lifecycle refused for another reason than an update (an unreadable, insecure or invalid reservation, an independent
copy owning the platform, a broken lock) is a problem the pass logs (`lifecycleRefusalProblem`).

The same problem in pass after pass is logged once, and again only after it changed or went away.

### The container

| Device | What |
|---|---|
| `eth0` | static address `.20`; network ACL `ye-drive`: in, only tcp 8090 (WebDAV) and 8092 (the pages) from Caddy and tcp 8091 from `youeye-control`, and for each office app tcp 8093 (WOPI) from that app's own network; out, only YouEye ID's port (the pages' sign-in), the dashboard's port 3000 (the header), the Control Panel's door (`youeye-control` tcp 3000) and, for each app whose own files Drive shows and each office app, that app's main container at its web port. Each pass writes the rules again, so a kept Drive gets a rule an update added |
| `ye-drive-wopi-<app>` | for each office app, a doorway (an Incus NAT proxy) on its network's gateway, port 3004 → Drive's port 8093; gone with the app, or when it is turned off |
| `smb` | Incus proxy: the host's port 445 on every address → the container's 445 (SMB from the home network) |
| `state` | `/var/lib/youeye/config/drive` on the host (shifted) at `/var/lib/youeye-drive` |
| `home-<person>` | the person's Home at `/drive/home/<person>` |
| `timemachine-<person>` | the optional SMB backup disk at `/drive/timemachine/<person>` |
| `shared-<group>` | each shared folder at `/drive/shared/<group>` |
| `versions` | `/var/lib/youeye/drive-versions` on the host at `/drive/versions` (`propagation=rslave`, `recursive=true`): the older versions Spine mounts read-only; added once Spine has the route for it |
| `fuse` | `/dev/fuse` (not required), for what Drive mounts for SMB: the apps folder ([Apps' own files](#apps-own-files)) and [Shared with me](#shared-with-me); added to a running Drive without a restart |
| `previews` | the thumbnails' cache, the volume `ye-drive-cache`, at `/var/cache/youeye-drive`. When the volume can't be made or isn't Drive's own, Drive runs without it: files, SMB and WebDAV as always, no thumbnails, and the pass logs why and tries again |

Drive's state folder holds `config.json` (written by the Control Panel), `control-token` (made once by the Control
Panel, 0600), `drive-door-token` (Drive's key for the Control Panel's door, made once by the Control Panel, 0600) and, written by Drive,
`devices.json`, `shares.json` ([Sharing from a Home](#sharing-from-a-home)), `stars.json` (each person's stars, `youeye.drive.stars.v1`, 0600,
replaced by rename; [Starred](#search-recent-and-starred)), `sidebar.json` (each person's order of the sidebar, `youeye.drive.sidebar.v1`, 0600,
replaced by rename; [The sidebar](#the-sidebar)), the box's name as a share now and before
a rename, and Samba's own state. Drive can write to this folder, so the Control Panel never follows a
link there: it reads only plain files (`O_NOFOLLOW`) and replaces files by renaming. A server restore stops Drive
while it replaces the config folder and starts it again after. The admin's choices are kept apart, in
`/var/lib/youeye/config/drive-settings/settings.json` (`youeye.drive-settings.v1`: who may use each shared folder,
`folders` with `members` and `level` for each Library folder an admin changed, the limit a new Home gets, and `time_machine` with `enabled` and `limit_bytes`), so Drive can't change them.

### config.json (`youeye.drive.config.v1`)

| Field | What |
|---|---|
| `people` | who may use Drive now: `id` (YouEye ID), `username`, `name`, `uid` (their Home's owner), `home` (mounted now), `home_pool` (the storage location their Home is on) and `home_available` (false while that isn't connected; missing means true); `time_machine_limit` in bytes while their Time Machine disk is mounted; `versions` (`<pool>/<volume>` under `/drive/versions`) while their Home has older versions |
| `shared` | each mounted shared folder, and each one whose storage isn't connected: `group`, `members` (people ids; everyone who may use Drive unless the admin chose; of a space with folders, those who may change every one of them, because a Drive still on an earlier image knows only the space and serves it whole), `pool` and `available` as for a Home; a space of the household folders also has `names` (by language) and `private`; `versions` as for a Home |
| `household` | the box's [household folders](market.md#household-folders), one a kind: `id`, `names`, `icon` (a Lucide name), `space` (its `shared` group), `at` (its place there) or `parts` (`[{id, names, at}]`), `access` (people's default, `read` or `edit`), `working` (true for downloads), `usedBy` (`[{app, name, access: read\|write\|whole}]`) `state` (`in-use`, or `unused` when no installed app declares it any more), `members` (the people who see it) and `level` (`view` or `edit`: what they may do; an admin among them may always edit) ([The Library](#the-library)) |
| `apps` | each installed app with its `name`, `icon` and `icon_dark` (its picture for dark mode, or `tile`: the light one on a light tile; [home.md](home.md#app-icons)), the shared folders it uses (for Drive's Apps page), and `files` for an app whose own files Drive shows: `name` (its folder), `kind` (`webdav` or `tree`), `view` (`files`, `photos` or `documents`), `write` (something in it can be changed), `upload` (a new file can be put somewhere in it), and `people` (who the app admits now) |
| `door` | the Control Panel's door (`http://<address>:3000`), only while an app has `files` or is an office app |
| `handlers` | the installed apps that open files ([Open with](#open-with)) and are not turned off: `app`, `name`, `icon`, `icon_dark`, `origin` (its web address), `people` (who the app admits now), and `wopi` (an office app: `discovery`, its address on the app's network; `gateway`, where the app reaches Drive; `clients`, the app network's addresses) or `files` (its types, address and messages, as in its manifest). An older Drive doesn't read it |
| `keep` | people who can't use Drive now but may come back (disabled, or removed and still restorable): their device passwords and stars are kept |
| `web` | Drive's pages: `origin`, `domain`, `dashboard`, `site_name`, YouEye ID's addresses (`identity_url` for the browser, `identity_internal_url` for Drive), `client_id`, the box's `language`, and `dashboard_internal_url` with `header_key` (where Drive's server reaches the dashboard, and its key there; always together); missing before the box has a domain and YouEye ID, or while an app holds `drive.<domain>` |

Drive deletes the stars, the sidebar's order and the device passwords of anyone in neither `people` nor `keep` when it reads the config (a config with no
people deletes nothing). Fields are only ever added.

## Folders whose storage isn't connected

A Home or shared folder can be on a drive that is unplugged. Drive then says so and never shows it empty: a sync client
would take an empty folder for deleted files.

- The config names it with `home_available` or `available` false. Drive also treats a folder that is not a mount point as
  missing, whatever the config says: that is the empty folder an unmounted volume leaves behind.
- The pages keep it in the list with "This folder's storage isn't connected", and every request into it answers 503
  `storage_missing`. The trash and uploads refuse the same way.
- WebDAV lists it at the top, and answers 503 for anything in it, and for a request for everything at once (`Depth:
  infinity`) at the top.
- Over SMB it is left out of the connection until it is back.
- The keeper never makes a new Home for someone whose Home is on a drive that is away
  ([control-panel.md](control-panel.md#where-homes-and-shared-folders-are)).

## Homes

- One volume per person: `ye-home-<person>`, `security.shifted=true`, mode 0700, owned by the person's uid. Its
  `size` is the limit; on ZFS it is a refquota (`zfs.use_refquota=true`), so snapshots don't count against it. The
  smallest limit is 1 GiB.
- Its config keeps `user.youeye.kind=home`, the person's id, username and uid, `user.youeye.backup=true`, and
  `user.youeye.delete_with_person` when the admin chose that the Home goes with the person.
- **Removing a person:** the removal dialog asks "Also delete their Home folder when the removal is final". Unticked
  (the default), the Home stays until an admin deletes it; ticked, it is deleted once the removal is final (after the
  7 days, or at once with "Remove now"). Restoring the person unmarks it. A removed or disabled person's devices are
  signed out at once; their passwords come back with them.
- The choice is noted on the Home before the removal itself; when Drive can't note it, the removal is refused (503,
  `drive_home_unavailable`) and nothing changes.
- An admin deletes a kept Home through `DELETE /api/drive/homes/<person>` (refused while the person may use Drive).
- A restored Home may come back under another uid than the one it was backed up with (the backup's uid is now
  another person's Home owner, or its person is gone): when Drive next reads its config, it gives every file in a Home
  owned by that Home's old uid to the Home's uid now (a walk that never follows a link), then the folder itself. A
  file that can't be changed (a damaged one) keeps its old owner and is logged; a Home that can't be opened is tried
  again at the next reload. Neither stops Drive for anyone else.

## The Library

The Library is the household's folders by what is in them: Movies, TV shows, Music, Photos, Downloads. They come from
the apps: an app declares the kinds it uses and the Market's dictionary names them
([household folders](market.md#household-folders)). A folder is a place inside a space (Media, Personal), and a space
is a `ye-shared-<space>` volume. A shared folder from before that dictionary, which has no kinds, is shown in the
Library as it is, whole.

**Who sees a folder.** Settings → Drive lists each space with its folders, the apps that use each, and two choices
(`PATCH /settings/api/drive/folders/<id>`):

- `members`: everyone, admins only, or a list of people. Until an admin chooses, a folder follows its space: a space
  that was kept to some people keeps every folder in it, also a new one, to them.
- `level`: `view` or `edit`. Until an admin chooses it is what the dictionary says for people (Downloads is View only,
  so nobody moves a file an app is still working on). An admin who sees a folder may always change it.

The config carries the answer for each folder (`members`, `level`). When the record of household folders can't be
read, the keeper goes on with the folders of its last config; if it doesn't know them either, shared folders are
served to nobody until it does, since one of them may hold a folder somebody is kept from. The same goes for the
shared folders without a recorded kind while an admin's setting names a folder the record lacks.

**What is shown.**

- A folder's name is in the person's language; two with one name get " (2)" in the order of their ids. A folder made
  of `parts` (Downloads: torrents and usenet) shows each part as a subfolder.
- A folder that no installed app uses any more is hidden while it is empty, and shown as long as it has files.
- A space with folders is not offered whole. What lies beside its folders is reachable for an admin who sees every one
  of them, in the pages only and to look at only ("Everything in Media").
- A folder's own top, and each part's, is never renamed, moved or deleted through Drive: apps have it mounted.
- Drive opens a folder's place step by step and never through a link, because an app may write in the space: a place
  that is a link shows as unavailable and is logged once. A place that is missing is made (2775, the household's).
- An id that is one of Drive's own words (`home`, `apps`, `with-me`) or a shared folder's name gets `_folder` in
  addresses.

**Files.** What people save from the pages or over WebDAV is written as the household (uid and gid 1000); over SMB it
has the person's own uid and the household's group, which every device login is in. What is made in a household folder
inherits the entry for group 1000 in its ACL ([household access](market.md#household-access)), so apps and other people
can change what one saves. Files in a Home are the person's own (their uid, 0600 and 0700).

An app that names a mode of its own when it makes a file or folder (0644, 0755), or sets one later, limits that entry:
the mode's group part is the ACL's mask. The pages and WebDAV, which work as uid 1000, still change what such an app
made as 1000; a person over SMB, who has only the group's entry, could not rename, change or delete it. So Drive opens
the mask again (`household_access.go`): it looks through the household's folders when a computer signs in and about once
a minute while one is connected, at the lowest CPU priority, and after a long look waits twenty times as long (half an
hour at most). Until then a computer is refused. It never adds the entry, so a folder whose household access the owner
took off stays as it is, and the ACL's other entries gain nothing. A file its app made 0600 is opened too, but a folder
that gives its group nothing (0700, as a database or a key store makes its own) stays closed with everything in it.

On the pages and over WebDAV a move between two folders of one space is a rename; between spaces it is a copy and a
delete. Over SMB every folder is a mount of its own, so a move between any two answers "not the same device" and the
computer copies and deletes.

The trash and uploads under way are in the space's own top (`.youeye-drive`), never in a folder an app reads.

No app's own volumes are ever mounted in Drive: a person's own files in an app reach Drive only through the app's API,
with that person's key, as the app shows them to the person ([Apps' own files](#apps-own-files)). Deleting a shared
folder first takes it out of Drive (out of every view, then the device), then deletes the volume.

## Sharing from a Home

A person shares a folder or a file of their Home with people at home, from its menu (Share). It stays where it is, is
still theirs, and counts on their limit. There are no links for people outside.

- **Who may:** only a Home's owner, and only for what is in it: not the Home itself, not Library folders or apps'
  files, and not what someone else shares with them. An admin has no view of what others share.
- **With whom:** single people, **Everyone at home** (people added later too), or both; each View or Can edit. A
  person has the higher of the two. A person can have 500 shares.
- **The mark.** The record in `shares.json` (`youeye.drive.shares.v1`, 0600: `id`, `owner`, `path`, `kind`,
  `everyone`, `people`, `created`, `changed`, and `stale` while an old version may still have the mark) is only half of
  a share. The item carries the share's id in the extended
  attribute `user.youeye.share`. A share is served only while the item at its path has its mark, so another file that
  merely gets the old name is never shared. Only the owner's own computers can see or change the mark, over SMB, as any
  extended attribute of their files; a mark no record knows says nothing.
- **Equal names.** In an owner's folder of Shared with me two shares of one name are `Plan.docx` and `Plan (2).docx`.
  The number is in the record (`number`) and stays while the item keeps its name, whatever else is shared or stops
  being shared. A name whose share ended, or whose item got another name, goes to no other item for a day (`ended` in
  `shares.json`), so a program that saves under a name it opened doesn't meet another file there. Two may have it at
  once: the share that had it, and, after Stop sharing, what is newly shared in the same place (not an item that was
  shared already and is moved there). Owners of one name are `Anna` and `Anna (2)`, counted over everyone in Drive:
  that changes only when one of them is added or removed.
- **Moving and renaming** in Drive's pages, over WebDAV and in Shared with me changes the record at once. After a
  change Drive did not make itself (the owner's, over SMB), Drive looks for the mark in the owner's Home: at most once
  in 5 minutes for each owner, up to 200,000 files and folders, never through a link. Until it is found the share is
  not served.
- **A folder above a shared file** that the owner renames or moves from a computer takes the share along at once: Drive
  watches the folders above each shared file too, up to the Home, and changes the records of everything in the folder
  before it judges what happened after. So a file saved right after its folder was renamed stays shared. A folder moved
  to where Drive doesn't watch is looked for in the owner's Home by which folder it is on the disk, not by its name: at
  once, or a minute after the last search of that Home. Moved out of the Home, its shares are Not found.
- **When it is not found** the owner sees it in Shared by me as Not found, with Stop sharing, and Shared by me carries a
  count of such shares until each is shared again or stopped. If something else has its name now, that file says **No
  longer shared** in Home, with **Share again** there and in Shared by me: the same people and levels, for what is there
  now.
- **When the owner saves it from a computer** it stays shared. Many programs save by putting a new file in the old one's
  place: they rename the old file away or delete it, then give a new one its name. Over the shared file itself
  (WebDAV, someone in a shared folder) Drive makes that rename and gives the new file the mark. The owner's saves over
  SMB go past Drive, so it watches the folders shared files are in and those above them (inotify, `shares_watch.go`; at
  most 1,000 folders, the shared files' own first).
  The new file takes over the share, and the old one loses its mark, only when Drive saw both steps: the file with the
  mark went from its name, renamed or deleted from a computer, and within a minute a regular file of the owner's with
  no share of its own came to the same name in the same folder. In every other case nothing is attached, and the file
  is one that says No longer shared: a name that comes back later, a link or a folder, someone else's file, something
  the owner renamed or put in the trash on Drive's pages, a save made while Drive wasn't running, or more changes at
  once than the kernel reports. A recipient's save holds the share by itself ([Shared with me](#shared-with-me)).
  When nobody saw where the old file went, the record says so (`stale`) until a search has taken the mark off it, also
  after a restart of Drive: until then two files may have the mark, and the one at the recorded path is the shared one.
- **Two items with one mark** (a copy made with its attributes): the one at the recorded path is served until a search
  meets the other. From then on neither is, until one of them is gone. While a program that saves has the shared file
  renamed away, no search takes a copy for it.
- **Stop sharing** takes the record and the mark away; the item stays as it is. It counts from the next request, also
  for a file someone has open over SMB: its next read or write is refused.
  An older version that someone's program renamed away while it saved goes to the owner's trash then, and also when only
  that person loses the share.
- **People who go.** A person removed for good is taken off every share, and what they shared ends. While the removal
  can still be undone, or while someone is disabled, both are kept and not served; the owner doesn't see them in the
  list, and a change of the share leaves them on it.

### Shared with me

What others share is on Drive's pages under Shared with me, over WebDAV and in the one connection, as a folder for
each owner. The same code answers for all of them (`with_me.go`), and looks the share up again at each request.

- A shared folder is opened at the folder itself, so nothing in it, such as a link, leads to the rest of the owner's
  Home. A shared file is reached by its own name only; what lies beside it does not exist for the recipient.
- **View** refuses every change, on the pages, over WebDAV and SMB ("read-only file system").
- **Can edit:** what a recipient makes belongs to the owner (their uid, 0600 and 0700) and counts on the owner's
  limit; when that is full the answer is `owner_full`. A shared item's own top can't be renamed, moved or deleted by a
  recipient. Moving something out is a copy into the recipient's folder, and the original goes to the owner's trash.
- **Trash.** What a recipient deletes on the pages goes to the owner's trash, which says who deleted it. The recipient
  sees and can restore only what they deleted themselves, while they may still edit. A delete over WebDAV or SMB is
  for good, as everywhere in Drive.
- **A new version** of a shared file (its menu, or `replace` in an upload) takes the old one's place, and the old one
  is gone.
- **Saving from a program.** Many programs save by writing a new file beside the document and renaming it over the old
  one. So someone who may edit a shared file can make new files beside it in the owner's folder: only they see them.
  They are kept in the owner's Home (`.youeye-drive/uploads/saves/<person>`) and deleted when unused for an hour; that
  includes a save under a name the owner has changed meanwhile. Renaming one over the shared file replaces it in one
  step, with its owner, mode and mark, so it stays shared. When a program renames the old file away first, its name is
  held for 10 minutes and the old file comes back if nothing took its place. An old document left among the saves goes
  to the owner's trash after the hour, and at once when it is deleted, emptied or renamed over while the new one is
  still empty, so a save that broke off loses nothing. (Emptied, a copy goes there; when the owner's Home has no room
  for it, the file is not emptied.) Restored from there, it is a file of the owner's and not shared.
- **Over SMB** Shared with me is a filesystem of Drive's own (FUSE, `/drive/with-me/<login>/`), because Samba runs as
  the recipient, whom the owner's Home (0700) refuses. Everything in it looks like the recipient's own; a request from
  any other uid is refused, links can't be made, and of extended attributes only what Samba keeps for Windows and the
  Mac passes. Without `/dev/fuse` it is left out of the connection, and the pages and WebDAV still show it.

## Device passwords

- Made in Settings → Keys and access → Drive passwords: a name ("Work laptop"), then the user name and the password
  are shown once. The user name is the person's username and a number (`anna~3`): each device has its own login, so
  Drive knows which device a connection is, and removing one ends that device's connections and no other.
- Drive keeps only the password's NT hash (for SMB) and an Argon2id hash (for WebDAV). The last use is when the
  device last signed in (from Samba's sign-in lines and its open sessions, and each WebDAV request).
- Removing one deletes it and ends its SMB connections at once. When Drive can't save the store then, the removal
  answers 500, but the device stays removed and signed out, and Drive saves the removal at its next write of the
  store (another change, a reload of a config with people in it, a sign-in's last use, its stop); removing it again
  saves it too. A reload applies its config even while the store can't be written (the device passwords of people
  gone for good are then out as well, saved later). A Drive that restarts before any write succeeds has the device
  back: remove it again.
- The user name may be typed in any case (`Anna~3` is `anna~3`), over SMB and WebDAV.
- The device store is in the box's settings (`config/drive`), so a full restore, or a System update's rollback, brings
  back the device passwords as they were then, a password removed since included: remove it again after a restore.

### Addresses

| How | Address |
|---|---|
| SMB (Finder, Files, Linux) | `smb://<domain>/<box>` |
| SMB (File Explorer) | `\\<domain>\<box>` |
| WebDAV | `https://<domain>/dav/` |

`<domain>` is the box's web address (its YouEye Name or home address), `<box>` its name as a share. SMB is SMB 3 only
with signing required, encryption when the client offers it, no NetBIOS, no guests and no printers. Caddy sends `/dav`
and `/dav/*` at the box's address to Drive's port 8090, outside the YouEye sign-in (devices sign in with their own
password, basic auth over HTTPS).

## The one connection

A computer connects once and finds the same four folders as the pages have, named in the person's language: **Home**,
**Library** (a folder for each one the person sees), **Shared with me** (a folder for each person who shares
something with them) and **Apps**. A part with nothing in it is left out.

**Its name** is the box's (`site_name`), so a computer shows "smith-home": letters of any script, digits, `-` and `_`,
anything else as one `-`, at most 80 characters; `Drive` when nothing is left or when it is a name that SMB or Drive
keeps for itself. After the box is renamed the name before it still works, unlisted (one name back). Two more shares
are there and unlisted, for computers connected before: `home` (the Home alone) and `apps`. A share for each shared
folder is no longer made: such a computer finds the folder in the Library.

**Views.** Samba serves files from disk, so Drive makes each device login a view, `/run/youeye-drive/views/<login>/`
(the login in lower case, other characters as `_`), which is the share's path. Its own folders are on a small
filesystem in memory and belong to root, so nobody can put, rename or delete anything there; what they show is bound
in from the opened folder it stands for, never through a link. A folder its person may only view is bound read-only,
and is so before anyone can reach it. Drive needs no disk device from Incus for this: under Incus's AppArmor profile
the container may bind folders and set a new bind read-only. It may not turn a bind read-only while a file in it is
open for writing, so a folder that becomes View is taken away and bound again. When views can't be mounted, only the
`home` and `apps` shares are there, and the pages show `home` as the address.

**When a connection ends.** At each new config, right after the views change, Drive ends the SMB connections of a
person who lost Drive, a Library folder or their Home, whose folder became View only, or whose folder's storage went
away, so that no file stays open in what they lost; the computer connects again by itself and sees what is left.
Removing a device password ends that device's connections. When Samba can't say which connections there are, the reload
answers an error and Drive tries again every minute. Something newly given to a person shows without a new connection. What is shared from a Home is checked
at each request instead.

**Free space.** At the top, in Library and in the other folders that are Drive's own, a computer is told the size and
free space of the person's Home (`dfree command`), because it asks there before it copies. A Library folder tells its
own volume's, a shared folder its owner's Home's.

**Files a computer makes for itself.** Windows' file attributes and the Mac's metadata are stored with the file (in
extended attributes). An app has nowhere for them, so under Apps they are kept in memory only, and the small files the
Finder and Windows leave in folders (`._*`, `.DS_Store`, `Thumbs.db`, `desktop.ini`) are refused there.

**WebDAV** shows the same four folders at `/dav/`. Their names, those of Library folders, people and apps, are found
in either way of writing an accent (one character, or a letter and an accent after it, as Macs write them). The addresses from before (`/dav/home/…`, `/dav/apps/…` and each
shared folder without kinds) still answer and are not listed. A move between two disks (Home and the Library, or
someone else's Home) is answered 502, so the client copies and deletes instead; a move or copy onto a folder that
holds the source, or into the source, is refused (403).

## Finding the box and connecting a phone

After setup, while Samba runs, look under **Locations** in Finder or **Network** in File Explorer
(with network discovery enabled). Drive announces the box name over mDNS and an ASCII host label over
WS-Discovery. Spaces become hyphens and accents are folded. A name without a letter from a to z (Windows reads `7`
as an address) falls back to the box’s current mDNS host name (`youeye`, or `youeye-2` after a conflict). So does
WS-Discovery while another device has the box's name: Finder shows the box's name as before, File Explorer shows
`youeye`, and the box asks for its name again every 10 minutes (after 1 minute when it loses a name it had). The keeper tells Spine after each pass. Renaming the box updates
both services. The SMB address still works on networks that filter multicast.

In Drive, open **Connect your computer** and make a separate device password for each device.
On iPhone or iPad, open **Files → Browse → … → Connect to Server** and enter `smb://<domain>`.
Choose **Registered User** and enter the device user name and password. On Android add an SMB server
in a file manager with SMB support. Drive has no sync client of its own. A sync tool can use SMB or WebDAV.

## Time Machine

An admin can turn on **Time Machine** in **Settings → Drive** and choose the space per person.
It starts off. On a Mac, open **System Settings → General → Time Machine → Add Backup Disk**.
Choose **Time Machine** on the box and sign in with a device user name and password.
The disk is announced over `_adisk._tcp` only while Drive serves Time Machine.

Each person with Drive access has their own Incus volume, `ye-timemachine-<person>`, made on the storage location their
Home is on (`lib/drive/time-machine.ts`). Its size is the limit (a refquota on ZFS), and Drive mounts it at
`/drive/timemachine/<person>`. A Mac sees what is really free there: the rest of the limit, or less when the box is
fuller. It fills that space before it deletes old backups, so Settings says when the limits on one storage location are
together more than is free there, or, where [older versions](#older-versions) are kept, would leave less than the 10 % free
below which those pause. Only that person's device logins get the `Time Machine` share, over SMB: it is never in
Drive's pages or WebDAV, has no older versions and is in no box backup. An admin sees the space each one uses.

- **Another limit** resizes the disks of the people who can use Drive. A limit under what one of them holds is refused. A disk whose size could not be
  changed goes on with the limit it has.
- **Off** disconnects the disks and keeps the backups. **Delete Time Machine backups** then deletes one person's disk
  for good. A disk of someone who can't use Drive any more can also be deleted while Time Machine is on.
- **Removing a person** marks their disk (`user.youeye.delete_with_person`), and a restore takes the mark away. Once the
  removal is final the marked disk is deleted, also when the admin kept the Home. Someone missing for another reason
  (older settings restored) keeps theirs until an admin deletes it.
- **Storage that isn't connected:** the place of each disk is recorded as [a Home's is](control-panel.md#where-homes-and-shared-folders-are),
  so nobody gets a second, empty disk while a drive is away. A disk that is away when its person is removed can't be
  marked: it stays until an admin deletes it, once its storage is connected.

## Drive's pages

Drive serves its own pages and their API on port 8092; Caddy routes `drive.<domain>` there (`configureDriveRoutes`,
outside the YouEye sign-in, as WebDAV is), and `drive.<domain>` gets a DNS record and a certificate like the box's
other names. An app installed before Drive had pages that holds `drive.<domain>` keeps it, and Drive's pages are
then not served (`driveHostHeldByApp`). The route follows that at every keeper pass (`syncDriveWebRoute`; app jobs and
removals ask for a pass), so removing such an app brings the pages at once. A pass that can't tell (YouEye ID or the
app list not answering) leaves the route as it is, and so does the start-up reconcile.

In an independent copy, YouEye ID gives the pages' client a new secret. The copy deletes both copied secret files, and
the keeper takes the secret YouEye ID holds over its own file, so the source box's secret never comes back.

**Sign-in.** The pages are a YouEye ID client (`youeye-drive`, first party like the dashboard: no consent screen),
made and kept up to date by the Control Panel (`lib/drive/web.ts`), its secret made once in the Control Panel's
folder and copied to Drive's (`identity-client-secret`). A browser without a session goes to `/auth/sign-in`
(authorization code with PKCE), and back to the page it asked for. Each request reads the person from Drive's
config again, so someone disabled or removed loses the pages at once. Drive's session lasts only while the YouEye ID
session it was made from does: each request checks it at `<identity>/identity/session/check` with Drive's client
credentials, the person, the YouEye ID session and the session's issue time (as native apps do, `native-apps.md`), and
keeps the answer for 5 seconds. Signing out on the dashboard or in an app, a password reset and "sign out everywhere"
so end it within seconds. A check that can't be made (YouEye ID down) is never taken for a yes: the session goes on
only while its last answer is under 5 seconds old. Then Drive gives nothing until YouEye ID answers again, but does not
take the session for ended: its calls answer 503 `identity_down`, not the 401 `sign_in` of a session that is over, so
an open page stays where it is and says so, one opened meanwhile offers Try again, and an upload goes on by itself.
Changes need the
`X-Drive-CSRF` header from `/api/me` and a same-origin request. The token answer's ID token is kept in an httpOnly
cookie sent only to `/auth/sign-out`, which answers YouEye ID's end-session with it as `id_token_hint` (no
confirmation page) while that session is live, and the dashboard when it has already ended.

A page whose session is over goes to the sign-in at its next call, and comes back to where it was. It stays when that
would lose something (`stayWhen` in `api.ts`, `stillopen.ts`): text in the text editor that isn't saved, or a file open
in an app that may change it. Then the page says "You are signed out. Sign in again to go on saving.", with **Sign in**
in a new tab. The file's own token goes on working for about 5 minutes after the page last could say that the file is
open, so saving works that long. When the person comes back to the page or saves, it first takes the new session's
CSRF token from `/api/me`, says that the file is still open and then saves. When someone else is signed in now, the
file isn't open to them: the page says that it is no longer open here and writes nothing. An app that saves by itself,
under the file's token, is taken out of the page; text in the text editor can still be copied or downloaded, and so
can what an app that goes by messages handed over. Leaving the file loads the pages anew, as theirs.

**What a person sees.** Their own Home, the Library folders they are among the `members` of, what others share with them,
and the apps that use those folders: nothing else, admins included (Drive has no admin view of files or shares; admins
see only space, in Settings → Drive). Paths are `/<root>/<path>`, where the root is `home`, a Library folder's id or a
shared folder's name; a shared item is `/with-me/<share id>/<name>[/<path>]`. Names that
start with `.` are hidden (in an app whose files go by their names they are shown, [Names](#apps-own-files)). So is what
programs leave beside files: `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini` and Office's lock files (`~$…`). Those are
in no list, search or Recent, but still there over SMB and WebDAV, where Office needs its lock files; they count in the
space used and go along when their folder is moved, deleted or restored, and a folder that holds nothing else is shown
as empty. Drive's own folder in each root (`.youeye-drive`: the trash and uploads in progress) is
never listed or reached.

| Page | Address | What |
|---|---|---|
| Home, a Library folder, a shared folder | `/files/<root>/<path>` | a grid, or a list with columns (name, changed, size; a phone shows rows) and sorting; a [search](#search-recent-and-starred), everywhere or in this folder; [New](#new-documents) (a new document or folder; on a phone under More); drag files or folders in to upload; a row's menu: Open (a file: [Open with](#open-with)), Star, Download (a folder as a zip), Share (in Home), Rename, Move, Copy, Older versions (a folder: See as it was, also in the folder's bar), Delete; a View folder has only what changes nothing. What is shared says so in the list |
| Shared with me | `/shared-with-me`; Shared by me: `/shared-with-me/by-me` | what others share, with whose it is and View or Can edit; what the person shares, with whom, its state, Change and Stop sharing |
| Recent | `/recent` | the files changed lately, everywhere or in Home ([Recent](#search-recent-and-starred)) |
| Starred | `/starred` | the files and folders the person starred, with where each is; on a phone a switch at Recent's top |
| Library | `/library` (`/household` and `/shared` open it too) | the folders the person sees, by space, with who else sees each, View only where it is, and the apps that use it |
| Apps | `/apps` | the apps with the person's own files (what each holds, and its state: the key to add, a refused key, not answering), then each app with the folders of the person's it uses, and its own page |
| An app's folder | `/files/apps/<app>/<path>` | like any folder; the change actions only where the app takes them; Delete says the file goes to the app's trash; Open in the app; Save a copy to Home (and Send to an app from Home) |
| A file open in an app | `/edit/<root>/<path>?app=<app>` | the app in a frame, under a bar with Back, the file's name and the app's ([Open with](#open-with)); a reload opens it again |
| A text file being edited | `/edit/<root>/<path>?text` | [Drive's own editor](#the-text-editor); a reload opens it again |
| Default apps | a dialog | the app that opens each type, or Ask every time; at the sidebar's foot on a computer, in Home's More menu on a phone, while an installed app opens files |
| Trash | `/trash` | what was deleted in the last 30 days, restore, delete for good, empty; it says how older versions find what is no longer here |
| A folder as it was | `/versions/<root>/<path>?at=<snapshot>` | the folder at an earlier time, to look at: a list of times and one step earlier or later, what is not in the folder now, and Download and Restore on each item ([Older versions](#older-versions)) |
| Connect your computer | a dialog | a tab each for Windows, Mac, Linux and phones: the SMB address (`\\<domain>\<box>`, `smb://<domain>/<box>`; on phones `smb://<domain>`), the WebDAV address on computers, and Make a password for this device (shown once); at the sidebar's foot on a computer, in Home's More menu on a phone |

**The header and the phone bar** are the native apps' (`native-apps.md`, [The header](native-apps.md#the-header-the-dashboards-menus-in-frames)),
copied from YouEye-Canvas into `drive-web/src/header.tsx`, `phone.tsx` and `shell-links.ts` with the same markup,
sizes and order: Drive's icon and "Drive" at the top left (Drive's Home), then the box's Home (named by the box's own
name), the app drawer (Ctrl/Cmd+K), the bell and the dashboard's account menu (`/embed/account?app=drive`, which adds
"Drive settings" for admins). On a phone, and in the installed app, a floating bar holds Drive's places (Home,
Shared with me, Library, Upload, Recent, Apps), with Upload as the main action (into the open folder, else into Home; an app's folder that takes no files says so), and the
person's picture, which opens the dashboard's account sheet. On a computer there is [the sidebar](#the-sidebar) instead; a phone has Starred as a switch in Recent. The page title is "Drive – <box name>"; with no box name Drive says
"Drive" or "Home", never "YouEye".

The look follows the box and the person: `/api/me` carries the person's header from the dashboard (name, picture,
unread count, theme mode and colours), asked of the dashboard at each page that opens as the native apps do (a look or
name changed elsewhere shows at the next page); the page sets `.dark` and the theme's colours, and asks `/api/header`
every minute while it is shown, which uses youeye-drive's copy for a minute and the unread count of the last 10 s (a
look picked in Drive's account menu makes that copy old; the page's own re-read of the space used after an upload or a
delete, `/api/me?header=kept`, takes the copy). The box's name is the dashboard's when it answered, none included.
When the dashboard can't be reached the pages work as before with the last header for up to 10 minutes, then with no
count on the bell, and try it again after 10 s.

### The sidebar

On a computer the sidebar is Home, Shared with me, Recent, Starred, Apps, the Library with its folders, then Trash.

- **Branches.** Home, each Library folder, and each app under Apps whose files go by their names, open in place: the
  arrow beside the name shows the folders inside, theirs too, without leaving the page. A branch reads only names
  (`GET /api/files?folders=1`), when it is opened; it shows 200 folders at most, then "Show all", which opens the
  folder's page. Photo albums and Paperless-ngx's documents don't open as branches. Which ones are open is kept in the browser, per
  person. What is made, renamed, moved or deleted in the pages, and every folder list the page reads, keeps them true.
  From the keyboard it is a tree: up and down between rows, right and left to open and close, Enter to go there.
- **Everyone's own order.** Drag an entry, or a folder within the Library, to its place; the same is in the row's menu
  as Move up and Move down, and "Usual order" puts it back. The order is the person's, on every computer:
  Drive keeps it in `sidebar.json` (`PUT /api/sidebar`), and `/api/me` carries it. It holds the entries' keys
  (`home`, `library`, …) and the Library folders' ids, not their names. Something new stands after what it usually
  follows; something that is gone for now keeps its place for when it is back. Two empty lists are the usual order. A person's order goes when
  their stars do.

### New documents

**New**, in the bar of every folder the person may change (Home, a Library folder, what others share to edit), makes a
folder or an empty document: it asks for the name, makes the file and opens it.

| Kind | Offered when | Opens in |
|---|---|---|
| Text file (`txt`) | always | [Drive's editor](#the-text-editor) |
| Document, spreadsheet, presentation (`docx`, `xlsx`, `pptx`), drawing (`svg`), diagram (`drawio`), CAD drawing (`dxf`) | an app the person may use saves that type ([Open with](#open-with)) | that app; the person's own choice for the type, or a question, when there are several |

With no office app on the box an admin sees a line that leads to the Market; others see nothing. In an app's own folder New
has Folder alone, where the app takes folders: files there are the app's.

- `POST /api/documents` `{folder, name, type}` makes the file and answers its `path`. It is there whole or not at all, with the
  folder's owner and mode, and never in the place of another file (`exists`, 409); a missing ending is put back. A View folder, a
  Library folder made of several parts, a storage that isn't connected and a full Home refuse it as they refuse a new folder.
- The empty files are Drive's own (`api/internal/blank`), a few kB each: A4 pages, the document's language from the
  person's (English, Russian, Spanish, German, French), always the same bytes. Their zip entries are
  stored, not compressed, with a fixed date and with their sizes in front, because LibreOffice refuses a stored
  entry whose size only follows it.
- An empty file saved over for the first time leaves nothing in the trash: the version from before is not kept when it is empty or is, byte
  for byte, one of Drive's own. One changed by a single byte is somebody's, and is kept as always.

### The text editor

A text file (`txt`, `md`, `log`, `csv`) of up to 1 MiB has **Edit** in the viewer for those who may change it, and a new one opens in the
editor at once. It is a plain field with Save (Ctrl/Cmd+S), the state in words, and the file's encoding.

- It opens the file as an app does (`POST /api/open` `{path, text: true}`, then `/open/<token>/file` with `If-Match`), with
  no app involved: only Drive's own page may use the link. So the version from before goes to the trash once per opening, a
  file an office app has locked is refused (`open_in_office`), and one renamed or deleted meanwhile is not written over.
- Encoding, byte order mark and line ends stay as they were: UTF-8, UTF-16 with its mark, or the old Windows
  letters (windows-1251 for a page in Russian, else windows-1252), which can be picked under the text because nothing in the file says which. A character the encoding doesn't have is said before
  anything is written, with "Save as UTF-8" as the way on.
- When the file was changed somewhere else since, saving stops and the page offers the person's text as a download and the file to
  open again. Back, another page of Drive and closing the tab ask first while something isn't saved.
- When the sign-in ends while something isn't saved, the page stays and says so (Sign-in, above). A save that was refused
  meanwhile is made by itself once the person is signed in again.

### Search, Recent and Starred

**Search** finds files and folders by name in every place the person sees: their Home, the Library's folders, for an
admin everything in each space, and what others share with them. Every word must be in the name, in any order; capitals
and accents don't count, so `cafe` finds `Café`, `ежик` finds `Ёжик` and `STRASSE` finds `Straße`. What is inside files isn't searched, nor are
apps' own files: in an app's folder the field filters that folder. **In this folder** filters the open listing only.
A folder opens in place and a file in the viewer; a file Drive can't show is shown selected in its folder.

Who may see what is looked up at every request, never when names are read: someone taken off a Library folder, or whose
share was stopped, finds nothing of it from the next request on. Every result is also looked for on the disk before it is
answered, so what is gone, or has another file in its place, isn't told. Something in two places (a Library folder is also in its
space, a shared folder in another one) is listed once, in the nearest.

The names are kept in memory, one index per Home and per shared folder (`api/internal/drive/index.go`):

- Read when Drive starts and when a Home or shared folder is added, then again 10 minutes after the last reading ended,
  one at a time. Drive's own changes (pages, WebDAV, Shared with me over SMB, files saved from apps) are in it at once;
  what is saved over SMB or by an app shows after the next reading. While a first reading runs, or a large folder that was
  just moved in is still being read, `partial` is true and the page says that results may be missing.
- A repeated reading doesn't keep a quiet disk awake while the file system still has the folders in its memory: with
  100,000 files in a Home it read nothing from the disk and took about 0.9 s of processor time (measured over 48 minutes
  with the reading and 48 without). The second reading after the files arrived still read about 9 MB. When there is too
  little memory for them, expect the disk to be read again.
- A disk that doesn't answer holds up only its own folders: after 30 seconds the next one is read beside it, and after 3
  seconds a search is answered without it (`partial`). Starred shows what is on it as last known.
- Left out: names that start with `.`, what programs leave beside files (`Thumbs.db`, `~$plan.docx`), links, pipes and the like, and other file systems. A folder whose storage goes
  away keeps its names, which nobody is shown until it is back.
- At most 1,000,000 names a box (about 85 MB). Beyond that a reading stops with the names it has, and Drive logs it once.

**Recent** is the files (not folders) changed or arrived in the last 30 days, by the later of the file's own time and
when Drive first saw it: a photo from last year, copied over today, is there. At a start Drive can't tell when a file
arrived, so the first reading takes the file's own time; so does what comes back from the trash or from an
older version. A new version of a file
counts from when Drive saw it, whatever its date. Left out: folders whose files come and go (`working`,
Downloads), what others share, and, for an admin, what is in a space beside its Library folders; search finds all of
them. The page groups the files by day (Today, Yesterday, This week, Earlier), **Everywhere** or in **Home**.

**Starred**: Star is in an item's menu, on its tile and in the viewer. Stars are each person's own, at most 1,000, kept in
`stars.json` by where the item is on the box. So a star follows a rename or a move made in Drive (pages, WebDAV, Shared
with me), its own or that of a folder it is in, whoever makes it, and stays on a document that a program saves by way of a
new file. Deleted, moved over SMB, or no longer the person's to see, it stays in the list as not found, with Remove; put
back (from the trash, say), it works again. A person's stars go when their device passwords do: when they are in neither
`people` nor `keep`. They are in the box's settings (`config/drive`), so a settings backup holds them, and restoring one
brings back the stars of that day.

### The installed app

Drive installs like the dashboard and Settings. youeye-drive answers `/manifest.webmanifest` itself, without a
sign-in (browsers ask for it without cookies): name "Drive — <box name>" ("Drive" alone with no box name), short
name "Drive", `id`, `start_url` and `scope` `/`, standalone, the box's language, and white (`#ffffff`, the page's own
light colour) as its theme and background, so the splash shows no flash. Its icons are the PNGs above (192, 512 and
a maskable 512), `apple-180.png` is the apple-touch-icon and `drive.svg` the favicon; the build copies them to
`/icons/`. The page has `theme-color` for light and dark as Settings has, which the person's own look replaces once
the page runs, and the phone's home-screen tags.

The service worker (`/sw.js`, from `drive-web/src/sw.ts`) keeps only what is the same for everyone
(`drive-web/src/pwa-cache-policy.ts`, as Settings' `lib/pwa-cache-policy.ts`): the build's code and styles, the fonts,
the icons, the favicon and an offline page (Settings' `public/offline.html`). The list is written into the worker at
build time, with a cache name of its own per build, so a new build drops the old cache. A page always comes from the
box (it checks the sign-in), falling back to the offline page when the box can't be reached; the API (Recent
included), downloads, uploads and the sign-in pass the worker untouched and are never kept. The page's CSP allows the
manifest and the worker from Drive only (`manifest-src 'self'; worker-src 'self'`).

### The dashboard and Drive

After each pass the keeper tells the dashboard what Drive's pages are (`PUT /api/ui-bridge/drive`, with the bridge
token): their address, the YouEye ID subjects of the people in Drive's config, and the SHA-256 of Drive's header key;
or none, while the pages are not set up (no domain or YouEye ID yet, or an app holds `drive.<domain>`). A dashboard
that has never been told counts as no Drive, and one the keeper can't reach keeps what it knew. The key is made once
in `drive-settings/header-key` and goes to Drive in its config together with the dashboard's address on the box's
network; while that address can't be read, the config goes without both, and the keeper still tells the dashboard the
key's hash from the file, so the list of people is always today's. The dashboard holds only the hash.

- **The header.** Drive's server asks the dashboard's `GET /api/v1/header/config` and `GET /api/v1/notifications`
  for the signed-in person with `X-YouEye-App: drive`, its key and `X-YouEye-User` = their subject. The dashboard
  answers only for someone on the list while Drive is set up (anyone else 403), without the app list: Drive is no app
  and has no permissions. Drive keeps each person's answer for a short while.
- **The app drawer.** `platform-drive` ("Drive", `/icons/drive.svg`, opening Drive's address in the same tab) is in
  the drawer, All apps and their search for a person on the list. Unlike Market and Settings it shows in All apps
  and counts there; it can be pinned, and a pin of Drive on a box that no longer has Drive is skipped.
- **The widget** and `GET /api/v1/drive` show Drive only for a person on the list, with Drive's icon. The widget asks
  for the address at every refresh: once an app holds `drive.<domain>` it has no link and asks that app nothing.

### The icon

Drive's icon is `packages/branding/icons/drive.svg`: a plain blue folder with no frame, so it stands on whatever is
behind it.
`node ui/scripts/render-drive-icons.mjs` renders from it `control-panel/public/icons/drive/icon-192.png`,
`icon-512.png` (transparent around the folder), `maskable-512.png` and `apple-180.png` (the folder on white, inside
the maskable safe zone), and copies it to `ui/public/icons/drive.svg`; all are committed.
`--check` renders again and fails when a committed file differs (a ui test runs it). A new icon is that one SVG and
its renders.

**Viewing files.** Switch between the list and grid in the folder bar. Drive remembers the choice on this device.
Only visible tiles request pictures or video frames. Open a photo, video, song or text file to view it full screen.
The arrow buttons, keyboard arrows and swipes move through supported files in the order shown. Double-tap or pinch
to zoom a photo and drag to pan. Text previews read and show up to the first 1 MiB. A text is read as its mark says
(UTF-8 or UTF-16), else as UTF-8 when it is that, else with the old Windows letters: Cyrillic (windows-1251) on a
Russian page, Western (windows-1252) on the others. The choice under the text reads the file on screen another way;
nothing is written, and Download gives the file as it is. The viewer includes Download and the
file menu. Video playback depends on the browser’s codecs. If a video cannot play, download it to open elsewhere.

**Music.** Opening a track queues the folder’s audio in the displayed order. Close the viewer to keep listening
while browsing. The player shows cover art when available, previous and next track, play or pause, and a seek bar.
Supported devices also offer lock-screen controls. Playback stops at the end of the queue.

**Thumbnails.** Listings mark files that may have a picture with `thumb: "image"` or `thumb: "audio"`.
Drive makes JPEG previews of JPEG (including EXIF orientation), PNG, GIF (first frame), WebP, BMP, TIFF,
HEIC and HEIF pictures and embedded covers in MP3, M4A and FLAC. Videos use the browser’s decoder.
The long edge is at most 256 pixels for tiles or 1600 for a larger preview. Images over 100 megapixels, those that
need more than 320 MiB of memory to open (a 16-bit PNG above about 40 megapixels, a progressive JPEG above about 45)
and files over 200 MiB (64 MiB for HEIC and HEIF) have no preview; pictures that need more than 96 MiB are opened one
at a time. Drive checks access to the source before each
cache lookup and refuses symbolic links. Two workers run at once for up to 15 seconds each; waiting for a big
picture's turn doesn't count. When 64 more are waiting, or a turn doesn't come within 40 seconds, the server replies
with 503 and asks the browser to try again in two seconds. A file without a picture (a song without a cover, a broken
photo) isn't tried again for an hour, one whose worker was stopped (out of time or memory) or couldn't read the disk
for five minutes, unless it changes.

The keeper mounts a separate 4 GiB volume, `ye-drive-cache`, at `/var/cache/youeye-drive`. It is excluded
from backups. While it isn't mounted Drive makes no previews, so they never fill the container's own disk. A preview is stored under its root and keyed by the path, byte length, modification time in
nanoseconds and size class. The browser can keep a private copy for a year, so include the file size and
modification time in the URL. Above 90% usage, Drive removes the least recently read previews down to 70%.
Removing a root from the configuration clears its cached pictures.

**Inline files.** With `inline=1`, Drive serves pictures (JPEG, PNG, GIF, WebP, AVIF, BMP), video (MP4, M4V,
MOV, WebM), audio (MP3, M4A, AAC, FLAC, OGG, OGA, Opus, WAV) and UTF-8 plain text (TXT, MD, LOG, CSV).
The browser can request byte ranges to seek. Drive sends a sandbox policy and disables content sniffing.
Everything else, including HTML, SVG and XML, downloads as an attachment.

**Uploads** go in pieces of up to 32 MiB (Drive takes 64 MiB), so a big file survives a phone that sleeps or a network
that drops: `POST /api/uploads` starts one, each `PUT /api/uploads/<id>` sends a piece at `Upload-Offset` (409 with
the right offset when it is not where the part ends), the page asks `GET /api/uploads/<id>` after a break and goes on,
and `POST …/finish` puts the file in its folder under a free name ("Video (2).mp4"). The part is written in the
folder's own volume, so the limit counts it. Parts nobody carries on with are deleted after 48 hours.
- One request works on an upload at a time; another gets 409 `busy` and tries again. A piece whose connection goes
  quiet for a minute ends.
- A finished upload's note stays an hour (its part is gone), so a page whose finish answer was lost, or that asks
  after Drive restarted, gets the file's path from status or finish and never sends the file twice. Try again after
  a failure asks status first; when Drive no longer knows the upload, the page looks for the file in its folder (its
  name or a free name, its size and date) before it starts again.
- Cancel (`DELETE`) waits up to 5 s for the piece the page stopped. When that piece still holds the upload, Drive
  answers 202 and deletes the part as soon as the piece ends.
- Names that start with `.` are not uploaded (Drive's lists hide them): the page says so for the picker and for a
  drop.

- `replace: true` makes the upload the new version of a file shared with the person (`path` is that file): the finish
  puts it in the old one's place.

**Delete** moves to the trash of the root it was in, kept 30 days. Someone else's item in a Library folder's trash
shows as not theirs and can't be deleted for good by them. The trash of a folder the person may only view is not
listed. What was deleted from a space beside its Library folders (before the space had them) is in the trash of each
admin who sees the space whole, who can restore it to where it was or delete it for good, whoever deleted it. When it is
a folder that is a Library folder's place now, or holds one, what was in it goes into the folder that is there. What
was in a Library folder is never in that admin's list as the space's, also while the folder can't be opened. A folder
that is no longer shown (unused and empty, or gone from the disk) still has its trash: restoring something shows the
folder again. For what is deleted in a shared folder, see [Shared with me](#shared-with-me).

**Opening a file.** A file opens in the app the person chose for its type, else in the only app that opens it, else
Drive asks ([Open with](#open-with)). Pictures open in Drive unless the person chose an app for them. A document no
installed app opens says so in its menu, with a link to the Market's office apps.

**The pages' code** is `control-panel/drive-web/` (React, in the dashboard's look, with its words in
`drive-web/messages/<language>.json`). `scripts/build-drive-web.mjs` builds it into the Control Panel's image at
`/opt/app/.youeye-runtime/drive-web`, where youeye-drive (from the same image) serves it.

Drive's page API (signed in, on `https://drive.<domain>`):

| Route | What |
|---|---|
| `GET /api/me` | the person, the pages' language, the CSRF token, their places (`root`, `kind`: `home`, `with-me`, `library`, `shared` or `space`, `name`, `icon`, `level`, `members`, `apps`, `parts`, space used), their apps, the Connect addresses, the box's name and the dashboard's address, and `header` (the person's header from the dashboard, when it answered) |
| `GET /api/header` | the person's header again (the minute's refresh of the bell and the look) |
| `POST /api/header/forget` | a look was picked in the account menu: the next header comes from the dashboard (204) |
| `GET /api/files?path=` | a folder's entries, and `write` (whether the person may change it); in an app's folder also `app` (`kind`, `view`, `write`, `upload`: whether files may be put in this folder, and `more`: the app has more there than Drive lists), at the apps folder's top each app's `state` |
| `GET /api/search?q=&in=` | names holding every word of `q` (1 to 200 characters, up to 10 words): `{entries, partial, more}`, at most 200: the exact name first, then folders, then the newest. Each entry is a listing's (`name`, `dir`, `size`, `modified`, `thumb`) with its `path`, its `folder`, its place's name (`place`), `changed` (in Recent: the later of modified and first seen), `read_only` where the person may only look, and `top` for something shared by itself. `in` (a page path) keeps to what is below that folder |
| `GET /api/recent?in=` | Recent, as the search answers, at most 100, newest `changed` first; `in=/home` for Home only |
| `GET /api/stars` | the person's stars, as the search answers; `missing: true` for one that isn't there, or that they may no longer use, and `also` with the other paths the person sees it at |
| `POST /api/stars` `{path, starred}` | stars an item, or takes its star away (a missing one too). Refused: `not_found`, `top` (a place itself), `star_limit` (409, 1,000 a person) |
| `GET /api/shares` | `{mine, with_me, people}`: the person's shares with their `state` (`served`, `not_found`, `twice`, `unavailable`; `replaced` when something else has the name), what others share with them, and the people at home they can share with |
| `POST /api/shares` `{path, everyone, people}` | shares an item of the person's Home, or changes its share: `everyone` is `none`, `view` or `edit`, `people` the level for each person's id. Refused: `top`, `link`, `forbidden`, `no_one`, `no_person`, `not_found`, `too_many_shares` (409) |
| `DELETE /api/shares/<id>` | stops one of the person's shares (204) |
| `GET /api/thumbnail?path=&size=s\|m&v=<size>-<mtime>` | a JPEG preview, 404 `no_thumbnail`, or 503 `busy` with `Retry-After` (ask again) |
| `GET /api/download?path=[&inline=1][&id=]` | a file, or a folder as a zip |
| `POST /api/folders` `{path}`, `/api/rename` `{path,name[,id]}`, `/api/move` and `/api/copy` `{paths,to[,ids]}`, `/api/delete` `{paths[,ids]}` | changes (move, copy and delete answer a result per path). `ids` are the `id`s of an app's items among the paths, by path ([Names](#apps-own-files)) |
| `GET /api/trash`, `POST /api/trash/restore` `{ids}`, `POST /api/trash/remove` `{ids}` or `{all:true}` | the trash |
| `GET /api/versions?path=` | a file's or folder's older versions, newest first: `{path, versions: [{at, time, dir, size, modified}]}`; 404 `no_versions` for a place that keeps none |
| `GET /api/versions/files?path=&at=` | a folder as it was in the snapshot `at` (See as it was); 404 `no_version` for a snapshot that is not there |
| `GET /api/versions/download?path=&at=` | a file as it was, or a folder as a zip |
| `POST /api/versions/restore` `{path, at}` | brings it back: `{path}` it came back to |
| `POST /api/uploads` `{path, name, size, modified, replace}`, `GET|PUT|DELETE /api/uploads/<id>`, `POST /api/uploads/<id>/finish` | uploads in pieces; the finish of one into an app may answer 409 `busy` with `sending: true` while the file is still on its way there: ask again |
| `GET|POST /api/devices` | the person's device passwords; a new one `{name}` answers the password once |
| `GET /api/open` | the apps that open files for this person: `{apps: [{app, name, icon, types: {<type>: {write, name}}, ready}], defaults: {<type>: <app> or "ask"}}`; `ready` is false while an office app has not said yet what it opens (the list waits a second for it at most; the question goes on, and the next list has its answer) |
| `POST /api/open` `{path, app, mobile}` | opens a file in an app: `{id, kind, name, type, app, app_name, origin, url, write}`, with `token` and `token_ttl` for `wopi`, `file` and `message` for `message` |
| `POST /api/open/<id>/alive`, `POST /api/open/<id>/end` | the page says the file is still open (every minute), or closed; 404 when it is not open any more |
| `PUT /api/open/default` `{type, app}` | the person's app for a type, `"ask"`, or `""` for none |
| `GET /api/usage` | the Home's space, also for the dashboard (CORS for the dashboard's address only) |
| `POST /auth/sign-out` | signs out of the pages and of YouEye ID |

In these answers `more` says that there are more matches than were answered, and `partial` that Drive is still reading
names, or that a disk didn't answer in time.

With a token instead of a sign-in: `GET|HEAD|PUT /open/<token>/file`, the one file open in an app
([Open with](#open-with)).

Without a sign-in: `/manifest.webmanifest`, `/sw.js` (no-cache), `/offline.html`, `/icons/…`, `/favicon.svg` (an
hour), and the build's `/assets/` and `/fonts/` (a year: their names carry their hash).

## APIs

Control Panel (also under `/settings/api/drive…`):

| Route | Who | What |
|---|---|---|
| `GET /api/drive/devices` | the signed-in person | Drive's addresses and their device passwords |
| `POST /api/drive/devices` `{name}` | the signed-in person (CSRF) | a new device password: `{device, password}`, once |
| `DELETE /api/drive/devices/<id>` | the signed-in person (CSRF) | removes one of theirs |
| `GET\|POST /api/shared-folders` | admins | what uses each shared folder, and deleting one nothing uses ([market.md](market.md#shared-folders)); Settings → Drive asks for it apart, so it is there while `GET /api/drive` doesn't answer |
| `GET /api/drive` | admins | each Home (state, limit, use, deleted with the person), each shared folder's members, size and the apps that use it, and a space's Library folders (`folders`: `id`, `names`, `members`, `level`, `apps`); never anyone's files |
| `PATCH /api/drive` `{defaultHomeLimitBytes}` | admins (CSRF) | the limit a new Home gets |
| `PATCH /api/drive/time-machine` `{enabled, limit_bytes}` | admins (CSRF) | enable or disable backup disks and choose the size per person |
| `DELETE /api/drive/time-machine?person=<id>` | admins (CSRF) | delete one disconnected backup disk: while Time Machine is off, or of someone who can't use Drive |
| `PATCH /api/drive/open-with/<app>` `{on}` | admins (CSRF) | whether Drive opens files in an installed app |
| `PATCH /api/drive/homes/<person>` `{limitBytes}` | admins (CSRF) | a Home's limit |
| `DELETE /api/drive/homes/<person>` | admins (CSRF) | deletes a kept Home of someone who can't use Drive |
| `PATCH /api/drive/shared/<group>` `{members}` | admins (CSRF) | `"everyone"` or a list of people |
| `PATCH /api/drive/versions` `{homes?, spaces?: {<group>: …}}` | admins (CSRF) | older versions on (`true`), off (`false`) or back to the default (`null`) for the Homes and each shared folder; 404 for a shared folder the box doesn't have |
| `PATCH /api/drive/folders/<id>` `{members, level}` | admins (CSRF) | who sees a Library folder (`"everyone"`, `"admins"` or a list of people) and `"view"` or `"edit"`; what is left out stays. 404 for an id the box doesn't have, 400 for someone who isn't a person here |

`GET /api/drive` also answers `versions`: whether the box can keep them (`available`: the Homes are on ZFS), each
place's `on`, the admin's `chosen` value and the room its versions take (`bytes`, from Spine's snapshot use: all of the
volume's snapshots, an admin's own included), and the
guard's last `note` and `pausedSince` (below).

The door for apps' own files (on the Control Panel's port 3000, only from `youeye-drive`'s address straight over
the container network, with the bearer token in `drive-door-token`): `POST /api/internal/drive/key` `{app, person,
make}` answers the app's address, the header with the person's key, the key's sha256 and the app's `drive:` with the
person's values filled in, or `{reason}` (`no_key`, `add_key`, `refused`, `busy`, `not_installed`);
`POST /api/internal/drive/app-started` `{app}` answers `{started}`, when an office app Drive opens files in was last
started (RFC 3339; null: not known now; 404 for any other app), and `POST /api/internal/drive/key-refused` `{app, person, key_sha256}` says the app refused that key
([Apps' own files](#apps-own-files)).

Drive's control API listens on port 8091, which only `youeye-control` reaches, and needs the bearer token in
`control-token`: `GET /internal/v1/status`, `POST /internal/v1/reload`, `GET|POST /internal/v1/people/<person>/devices`,
`DELETE /internal/v1/people/<person>/devices[/<device>]`.

Drive's pages use its API on port 8092 (`/api/…`, with the page's session and, for a change, `X-Drive-CSRF`). It may
change with the pages, which the same image holds; a page left open over an update loads itself again. Those named in this page:
`GET /api/me` (the person, their places, `sidebar`), `GET /api/files?path=` (a folder's list; `&folders=1`: only
`{path, folders: [{name}]}`), `POST /api/documents`, `PUT /api/sidebar` `{entries, library}` (two lists of keys, at most 500 each; 204),
`POST /api/open` (`{path, app}`, or `{path, text: true}` for Drive's own editor).

**Refusals.** A refused change answers `{error, code}`: `error` is English, for logs and older readers, and `code` says
why. The pages show the code's sentence in the person's language (`driveRefusals` in `control-panel/messages/`, the
codes in `lib/drive/refusals.ts`), never `error`. Drive's control API sends `password_limit` (409), `bad_name` (400),
`setting_up` and `no_such_password` (404) and `not_saved` (500), which the Control Panel passes on; the others are the
Control Panel's own. Without a code, or with one the page doesn't know, it says only what didn't work. A new refusal
needs its code in `refusals.ts` and its sentence in all five languages.

## Older versions

Drive keeps older versions of the Homes and shared folders as Incus snapshots of their volumes, so a file changed or
deleted by mistake, or a folder hit by ransomware, can be brought back as it was.

**What is kept.** The keeper pass (`lib/drive/versions.ts`) takes one snapshot an hour of each volume that keeps
versions, named by the hour in UTC (`drive-YYYYMMDD-HHMM`) and described `youeye-drive-version`; Incus deletes it after
48 hours (`expires_at`), and the first one of each day in the box's time zone after 30 days. Only snapshots with that
description are ever deleted or shown: an admin's own snapshots, and a name already taken by one, are left alone. The
pass deletes what expired itself as well (after letting go of its mounts), so a snapshot Incus could not delete while
it was mounted does not stay.

**Which places.** Every Home, and every shared folder unless one of its household folders is `working` in the Market's
dictionary (Downloads, so the Media space): its files come and go, and snapshots would keep each finished download for a
month. A space that may hold downloads is off as well: one an installed app has whole without naming a folder of it (an
app from before the household folders, `mayHoldWorkingFolder`). The admin's choice in Settings → Drive → Older versions wins (kept in `settings.json` as `versions: {homes,
spaces: {<group>: bool}}`; nothing there is the default). While the household folders are
not known (neither from the record nor from Drive's config), or an app is being installed, updated, restored or removed,
a shared folder with no choice gets no new ones. Snapshots are of a whole volume, so the choice is per space, not per folder.
A Library folder's versions are read at its place in its space's snapshots.
Turning it off takes no more; those already taken stay readable until they expire. Drive's pages offer versions for a
place only once it has some. Only volumes on a ZFS pool keep versions, and only while their storage is connected; Settings says so
when the Homes' pool is not ZFS, and on the row of a space whose storage is not (its `available: false`, from the last round's `notZfs`).

**Room.** A snapshot takes only what changed since, but a deleted or rewritten big file stays in the snapshots until
they expire. The pass checks each pool's free room before it takes any (the Data area from Spine for `default`, Incus's
pool resources for another): under 15 % free it deletes the oldest Drive snapshots in that pool until 20 % is free, or until those left take less than
1 % of the pool: a disk full of files stays full without them, so people keep that much history. They go from the Homes
and spaces whose versions take 1 % or more (from the one that takes most, when none does): what one person deleted never
costs another their history. ZFS counts a volume's
snapshots together, so one an admin made there by hand counts too: while it holds more than that on a nearly full
disk, that volume's go until 20 % is free, and the others' stay. Spine says what they
take before and after each (`snapshot-use`; ZFS frees the pool's room only seconds later, and nothing waits for it under
Drive's lock). At most 12 go in a pass, one while Spine can't say for every volume of the pool; one held open over SMB is skipped. After an early
delete that did not make room enough, the next version is made in the next hour. Under 10 % free it takes none. What it did is kept in
`/var/lib/youeye/config/drive-settings/versions-state.json` (`youeye.drive-versions-state.v1`), logged once and shown
in Settings for 30 days ("On 3 March the disk was nearly full (13 % free), so 14 older versions were deleted early, the oldest first").

**Mounts.** ZFS can't show a snapshot inside the container, so Spine mounts each one read-only and idmapped under
`/var/lib/youeye/drive-versions/<pool>/<volume>/<snapshot>` ([spine.md](spine.md#drives-older-versions)); the pass sends
it the whole wanted list each time, and a volume whose snapshots it could not read as `keep` (its mounts stay). A Home's or shared folder's delete and a restore over it let go of its mounts first
(a mounted snapshot can't be destroyed). A backup restore of a Home or shared folder replaces the volume and its
snapshots with it: the older versions from before the restore go, and the restore dialog says so.

**On Drive's pages** (`api/internal/drive/versions.go`) a person reaches only the versions of the places they see now.
Each snapshot is opened as its own `os.Root`, so nothing in it reaches outside it, and Drive's own folder and the
volume's `.zfs` stay hidden there as everywhere (`.zfs` is refused, 404, on the pages and over WebDAV, and vetoed over
SMB). A file's versions are those that differ from each other and from the file now (by size and time), so a file
nobody changed has none; of snapshots that hold the same one, the newest stands for them all.
A folder's are every snapshot that has it. A name that was a folder and is a file now shows a file's. Bringing back:
- a file goes back to its place, and the file there now goes to the trash;
- a folder comes back beside the one there now, under a free name ("Photos (2)");
- an item that is gone comes back to its place, with the folders above it made again;
- a file shared from Home stays shared, with the version brought back; the one in the trash no longer is.
Where the person may only view, there is nothing to bring back (403), only to look at and download.
The copy is made in Drive's own folder first and moved into place once whole, so a failure or a full disk changes
nothing. The answer says where the item is now and whether a file there went to the trash (`{path, replaced}`).

The pages offer it only in places whose `/api/me` entry has `versions: true`: Older versions in a file's menu (each
version by when it was saved, Download, Restore), See as it was in a folder's menu and bar (on a phone in More). A
Library folder made of several has it in each of those, not at its top; what others share and the apps folder have
none. The message after a delete says how long the item stays in the trash and that its older versions stay too; Delete
forever says that they go by themselves within 30 days; Connect your computer names Previous Versions on Windows.

**Over SMB** the same snapshots are Windows' Previous Versions (and the `@GMT-` names other clients use), through
Samba's `shadow_copy2` (`shadow:format = drive-%Y%m%d-%H%M`, `shadow:localtime = no`). It takes one folder of snapshots
for a share, but a login's view ([the one connection](#the-one-connection)) is made of folders of several volumes. So
Drive mounts a filesystem of its own at `/drive/older` (`versions_fuse.go`): `/drive/older/<login>/<snapshot>/` is that
login's view as it was, with Home, Library and each folder at the name it has now, looked up in the mounted snapshots at
each request. It is read-only, opens for its person's uid alone (and root), and shows nothing the person does not see
now. A snapshot holds only the places it is of, so a time may have Home and not Library. Shared with me, Apps and an
admin's "everything in the space" have no Previous Versions. Like the apps folder it needs `/dev/fuse`; without it the box's share has
none, and the pages still do. The settings differ by login, and `shadow:snapdir` takes no substitution, so each share
includes a file per login, `/run/youeye-drive/samba/versions/<login>.conf` (named as smbd writes `%U`: `anna_1.conf`
for `anna~1`), empty for a login with no place that has versions; the unlisted `home` share includes
`<login>.home.conf`, which points at that Home's own snapshots.

**What it doesn't do.** Versions are on the same disk: they are no backup, and a lost disk takes them with it.

## Open with

Drive opens a file in an installed app whose manifest says which files it opens
([`opens:`](app-manifest.md#open-with)). There is no code for any app in Drive, only three ways to open:

| Kind | For | How the app gets the file and saves it |
|---|---|---|
| `wopi` | office apps (Collabora Office for Web, ONLYOFFICE Docs) | its server reads and saves over WOPI |
| `link` | an app that takes addresses | its page reads one link and saves to it |
| `message` | an editor made to be embedded (draw.io) | Drive's page hands the file to the app's frame and takes back what it saves |

**Who may open what.** Installing the app is the approval: it is in Open with at once. Settings → Drive → Open with
turns each app off and on (`openWith` in the settings file; a removed app's choice goes, a restored one's stays). A
person sees the apps that admit them, for Home, the Library folders they see and what others share with them; the apps'
own files (Apps) and older versions are not opened this way. An office app tells which types it opens, and which it can change, in its discovery (asked with
the app's own web address, kept an hour, asked again when a type is missing).

**What a click opens.** The person's own choice for the type comes first (Default apps, or "Always use" when Drive asks).
Without one, what Drive shows itself (pictures, videos, music, plain text) opens in Drive; anything else opens in the
one app that takes it, and between several Drive asks. A document nothing opens says where to get an app.

**What the app gets.** The one file, while it is open, and nothing else: no list, no other file, no new files.
Opening makes a token (32 random bytes; Drive keeps only its SHA-256, in `open-files.json` in its state folder, so a
restart of Drive closes nothing). It works while the page says every minute that the file is open, 5 minutes after
the last time, and 12 hours at most. When the person closes the file a link ends at once; an office app may still
save for 5 minutes, because it writes the last changes after its last person has left. Every use asks again whether
the person may use the file and the app: someone disabled, taken out of the folder or out of the app, no longer shared with, or an app
turned off, loses it at once, also in the middle of a save. What others have open is not touched: an app that is
stopped, updated or turned off for a while opens nothing meanwhile, and its open files work again when it is back (a
save by messages waits for it: 503 `busy`). Signing out of Drive closes its pages, and what was open in them ends
within those 5 minutes. A file renamed, moved or deleted in Drive's pages or over WebDAV is closed for
the apps that had it open, so a save never lands in another file that takes the name; while it is being moved, its
saves are refused (503). Bringing back an older version closes nothing: the app's next save goes over the version
brought back, which is kept in the trash. Drive can't see any of that over SMB. Drive never writes a token to its log; an app that
takes links gets the token in an address, and its own server may log that.

**Saving.** The whole new file is written first and then takes the old one's name, with the folder's owner and mode,
so nobody sees half a file. The version from before goes to the trash ("Earlier version") at the first save, and
again when anything else changed the file in between, another app included (never one that is empty or [as Drive made it](#new-documents)); saves that follow each other don't fill
the trash, nor do those of people who edit together in the same office app. A file over the folder's limit is
refused and the old one stays; so is one that no longer fits the Home of the person who shares it. A type that an app only shows, or can't save, opens to view.

**Office apps (WOPI).** Drive's page sends the token to the app's frame in a form, and the app's server calls Drive:
CheckFileInfo, GetFile, PutFile, Lock, GetLock, RefreshLock, Unlock and UnlockAndRelock. The calls go through a
doorway on the app's own network (`http://<gateway>:3004/wopi/…`, [The container](#the-container)); the app's rules
let it out to there, Drive's let in only that app's network, and Drive takes a token only from the addresses of the
app it was made for. When the app publishes proof keys, its calls must be signed. A file has one id for everybody,
so people who have it in the Library, or shared from someone's Home, edit it together in the same app. A lock lasts 30 minutes unless it is
renewed; a save under another lock is refused (409), and so is one by a link or by messages while an office app has
the file locked (`open_in_office`). It takes the right to change the file (401 without), and ends when nobody who has the
file open in that app may change it any more (their share ended, or is to look at only). It stays while only the file's
name is missing, in a folder that is there and may be changed: another program may be putting a new version in its place.
No other app can reach the doorway, and an older Drive that doesn't know of it
answers nothing there. An office app that was started again doesn't know its lock's name any more. When it asks for a
lock its own older one is in the way of, Drive asks the Control Panel's door when the app was last started
(`app-started`, for at most 3 seconds; the answer is used for 5). A lock last used before that start gives way,
however many people have the document open: they share the new one, and a page that wakes up later with the old name
saves nothing (409). Another app's holds. One used since then (the app kept running, and let go of the document while Drive was
away), or whose app's start is not known (the door does not answer, or the app is being changed), gives way only when
no one else has the file open for writing in the app and the old name was not used since Drive's own start. Known limit: the start is the container's. An
app that restarts itself inside a container that keeps running is not seen; its old lock then runs out.

**Links.** `${open.read}` and `${open.save}` are `https://drive.<domain>/open/<token>/file`: GET (with ranges) and
HEAD read it, PUT saves it, only when the app declares `write` and the person may change the file. Only the app's
own web address may read the answers from another page (CORS, no cookies). With `If-Match` a save goes through only
over that version (412 when the file has changed).

**Messages.** The page listens only to the app's frame, from the app's own address, and sends only there. When the
app says it is ready it gets the file; what it saves is written over the version it was read as, at most every five
seconds, the newest last, and what still waits is written when the person goes back. A page closed with changes not
written asks first, and still sends them when they are under 60 kB. A file that isn't text is not given to an app
that takes it as text. If the file changed elsewhere in the meantime, saving stops and the page offers the person's
own version as a download and the file to open again. A save that could not be sent for 15 seconds is still tried
every five, and the page offers that download meanwhile.

**When the app isn't there yet** (after a restart of the box Drive answers minutes before the apps do) the page says
"{app} is still starting. The file opens by itself." and tries again (`reopen.ts`). Drive can't open a file in an office
app before the app has said what it opens (`app_unreachable`): the page asks again every 3 seconds (`openOnceThere`).
Then the file has a frame (`begin`), and Drive notes with the open file that the app has asked for it: its first WOPI
call, or the first read of a link. The answer to the page's "still open" says so (`X-Drive-Asked: 1`), also after a
restart of Drive.
- An office app has 15 seconds from when its frame has a page, or a minute when none comes. If it has said nothing by
  then and not asked for the file, it gets a fresh frame, again and again, with pauses that grow to 30 seconds. One that
  says something has a minute to ask. One that says it could not get the file, and never asked for it, is tried again at
  once: its doorway to Drive isn't there yet.
- An app that takes a link or messages gets the line after 15 seconds, until it has read the file or says that it is
  ready. Large web apps load slowly, so it gets a fresh frame only after 60, 120 and 240 seconds, and not while the
  person is in its page (they may be signing in to it).
- Right before each fresh frame the page asks once more: an app that has asked for the file never gets another one.
- After ten minutes the page stops and offers **Open again**.

**When Drive was away** (a System update starts it again, often together with the office app) the page brings the
document back (`reopen.ts`). An office app that says it could not get the file (`Action_Load_Resp` with
`success: false`, as Collabora does) is opened again in a fresh frame once Drive answers, under the same token. Drive
answers the page before the app's doorway to it is set up (in a System update up to a minute earlier), so an app that
still can't get the file, says nothing for 15 seconds because it isn't there yet, or starts and doesn't say within a
minute whether it has the file, is tried again with growing pauses, eight times at most; once it says that it has the
file, nothing more is tried. That happens by itself once for an open document; when the app gives up another time, the
page says so, with **Open again**. An app that never says whether it has the file (ONLYOFFICE) is not opened again by itself: after Drive
was away the page shows a line with **Open again**. Pressed while the app is still starting, the file is tried again in
the same way until the app says something. Each answer to the page's "still open" names the run of Drive that
gave it (`X-Drive-Run`), which is how the page knows. An app that still works is left alone, since it holds what was
typed; what it holds is also there when the person presses **Open again**.

**The page's rules** (CSP) let it show and send forms to the web addresses of the person's apps only, and show
YouEye ID (an app behind the YouEye sign-in goes through it on a first visit). A page that was open before an app
was installed loads itself again once.

**An app that stops answering** is still in the person's choices: opening a file in an office app then says that the
app isn't answering, and any other app's frame shows what its address answers. While an office app's address can't be
read, the keeper leaves its doorway as it was, as long as the app keeps the same network; after a restart of the
Control Panel the doorway comes back once the address can be read.

## Apps' own files

An app whose manifest has `drive:` ([Files in Drive](app-manifest.md#files-in-drive)) shows each person their own
files in it, in a folder under the **apps folder** (`apps`; `apps_files` when a shared folder is already named
`apps`): on Drive's pages (Apps), over WebDAV (`/dav/Apps/`, in the person's language) and over SMB (Apps in [the one connection](#the-one-connection)). Drive has no code for
any app; it follows the declaration: a WebDAV app (Nextcloud) is read and written over its WebDAV, a `tree` app
(Immich, Paperless-ngx) is made from its JSON lists. Only the apps the person may open now (their admission) are
there, and nothing of anyone else's.

**The door.** Drive keeps no key. When a person opens an app's folder, Drive asks the Control Panel's door
(`POST /api/internal/drive/key`) for that person's key, from their vault ([App keys](app-manifest.md#app-keys)), made
on first need as for a connection (the folder's first opening makes it; its row in Keys and access then says
"Used by Drive"). The Control Panel answers only `youeye-drive`'s own address, straight over the container network (never
through Caddy), with Drive's key for the door, for a person in the config it last wrote, whom the app admits, and an
installed, settled app. It hands over the app's address on its own network, the header the key goes in and the
declaration with the person's values filled in, never the vault entry. When the app refuses the key (401 or 403),
Drive tells the door (`key-refused`), which makes a new one once, as for a connection; Drive then asks again once.
A document list's tag names are optional: when the app does not give them (a role that may list documents but not tags
answers 403, or the call fails), the documents are listed without tags, the key is not reported, and the failure is
kept for a minute: a list without tags is kept only as long, so the tags show again within a minute of the app giving
them.
Without a key, the folder says why: no key yet ("Your <app> key is made when you open this"), `add_key` ("Open
<app> once, then come back", with the app's link and Add key in Keys and access), `refused` ("<app> no longer takes
your key", Make a new one), or the app not answering (Try again). When Drive could not make a key (the person had
not opened the app yet), it tries again a minute later at the earliest (connections wait ten minutes), so a person
who opens the app and comes back has their folder within a minute.

**Names.** An app can have many files of one name; Drive tells them apart by a number ("scan.pdf", "scan (2).pdf"), at
first in the order of their ids. An item then keeps its name while others come and go, also past the listing, so a
delete or an open by name over WebDAV or SMB is of the item that was shown. The name of an item that is gone from a
`tree` app goes to no other item for an hour (unless the person puts a new file there under it). Drive remembers this in
memory, for a folder that was looked into in the last 24 hours, and for the 4,096 folders and 200,000 names looked into
last. In the pages, renaming an item to its own name in the app takes the number away, once no other item goes by that
name; over WebDAV and SMB the item answers to its own name as well, so a client may hear that the name exists. In an app
whose files go by their names (`webdav`) a name that starts with a dot is shown and used as it is, on the pages, over
WebDAV and SMB and in zips, so a mirror tool finds the `.config` it put there. Copied to Home on the pages, where such
names are hidden, it becomes `_.config`; a copy over WebDAV or SMB keeps its name. The titles in a `tree` app are not file names: a leading dot is shown as `_.` there, as
are Drive's own names (`.youeye-drive`, `.zfs`) in every app. Drive still has to change a name with a dot or space at
its end, one with `\`, and one of two that differ only in capitals: a tool that mirrors a folder into an app must not
meet those. Drive's
pages also send each item's `id` (what the app knows it by) with its path: Drive takes the item with that id in that
folder, by whatever name it has now, or answers `not_found`.

**Network.** Drive's rules (`ye-drive`) let it out only to the door and, for each app with files in Drive, that app's
main container at its web port; the keeper writes them at each pass from the installed apps. Calls go straight to the
address the door gave, through no proxy, and follow no redirect.

**Changes.** Only what the declaration allows: a WebDAV app with `write: true` takes uploads, new folders, renames,
moves inside it, and deletes; a `tree` app takes uploads into a folder that declares `upload`, and deletes where it
declares `delete` (into the app's own trash where it has one). A read-only app takes none (`read_only`, 403, on the
pages' API and over WebDAV; access denied over SMB). Files are copied between an app and Home or a shared folder, never
moved (`cross_app`). A file written to an app over WebDAV or SMB waits in the person's Home (`.youeye-drive/uploads`,
so their limit counts it; deleted after 48 hours if left) and goes to the app when it is closed; an app that refuses it
makes the close fail (Linux's kernel client, `mount -t cifs`, does not pass a failed close on to the program; a sync of
the finished file tells it, unless the file is empty). A file that did not arrive whole (the client went away, no space
in Home) is never sent: what the app has stays as it was. Over SMB Drive knows this only from a client that sets a
file's size before it writes it, as Windows does, or writes a later part before an earlier one: such a file is sent
only once every part is written, and until then its close fails (so a file with holes, such as a sparse disk image,
can't be saved into an app's folder over SMB). A client that writes from the start to the end and goes away in the
middle looks the same as one that is done, so what it wrote is sent. What Drive itself cuts off is not: when Drive
stops (an update, a restart) or ends a computer's connection (a revoked device password), the files that computers have
open for writing in an app stay there as they were, and a new one does not arrive.
A `tree` app can only add a file, not replace one: saving over one that is there is refused (403, access denied over SMB) rather than sent as a second document. (An empty
one, made by a client that writes it in a second step, gives way to the whole one; in an app that can't delete it
stays, and each save adds a document beside it.) Such an app gets a file only when it is closed, never at a sync, so
there Linux's kernel client hears of no refusal. A new file never goes over one that came in the app since Drive listed
the folder (409, or "exists" over SMB); saved again, it replaces that one. (In a folder with more than 10,000 items, a
file that Drive does not list can't be replaced: each save answers 409.) A `LOCK` never empties a file. A copy from an
app into Home or a shared folder is made in Drive's own folder there first, and takes the place of what is there only
when it is whole; what came there meanwhile is never replaced (409). A file copied, moved or renamed onto one that is
there replaces it in the app itself (`Overwrite: T`), over Drive's WebDAV and over SMB: the old file is there until the
new one is, and the app keeps what it keeps of it (Nextcloud a version). A copy or move onto a folder in an app, or of
a folder onto a file there, first renames the old one to "<name> (replaced xxxxxxxx)" beside it: it is deleted once the
new one is whole, and gets its name back when that fails. (One that the app then won't delete or rename stays there
under that name.) A file shown under another name (a number after it, say) is written under its real name (a folder
that replaces one gets the shown name), and a name that Drive would show changed is written as the person gave it. Over
SMB only an empty folder can be removed as a folder (what a client deletes in it first goes to the app's trash file by
file).

An upload from the pages into an app is sent on by Drive itself once all of it is there: it goes on when the page is
closed, and the page's finish call waits for it at most 25 seconds at a time. When the app's answer is lost on the
way, Drive looks: a WebDAV app that has the file has it, one that does not is sent it again under the same name. A
`tree` app can't be asked, so the page says that the app did not answer (`app_unsure`) and nothing is sent twice.
A restart of Drive during such a send ends the same way. Cancel stops the send. Someone who loses the app meanwhile
has their send stopped.

**SMB.** Samba serves files from disk, so Drive mounts the apps folder as a FUSE filesystem (`/dev/fuse`) in its own
container at `/drive/apps`: `/drive/apps/<login>/` is a device login's apps folder (lowercased, other characters as
`_`, as Samba names it), owned by its person's uid, 0700, with `default_permissions`. A request from any other uid
(root aside: Samba makes some calls as root) is refused, and every lookup and read ends within 30 seconds (a stuck app
answers an error, never a hung client); the upload at a close goes on while it moves. It is bound into the login's view
as Apps, where what a computer keeps beside a file is held in memory only. A new file is in the app once it is closed:
until then its name shows it as it is so far, but it can't be renamed or opened a second time, and its folder can't be
removed. A file deleted while it is open for writing stays deleted, whatever is still written to it, and one that a
rename puts another file over is gone the same way; a file renamed or moved meanwhile is saved under its new name. That
holds whoever of the person's doors does it (another computer, WebDAV, the pages), also for a folder the file is in.
When it wasn't the computer that has the file open, a save of a deleted one answers an error. In the moment a file is
written or sent to the app, the others are told that it is busy (`in_use`, 423; EBUSY over SMB). The unlisted `apps` share's path is `/drive/apps/%U`, for the device logins of people with any app's
files; it stores no extended attributes or DOS attributes, and its locks are Samba's alone. Drive mounts it when it
starts and checks it every 30 seconds (so `/dev/fuse` added to a running Drive is used within half a minute); without
`/dev/fuse` Drive runs with no Apps over SMB, and the pages and WebDAV still show the apps. At a stop Drive lets the
mount go within 5 seconds, even during a stuck read.

SMB clients read a file with several requests at once, in any order, while an app's download only goes forward. So an
open file keeps up to 4 downloads, each with a window of what it brought: a read up to 8 MiB ahead waits for the
download (from a slow app it gets a download of its own after 10 seconds), one a little behind is answered from
memory, and only a real jump (a player asking for a video's end) starts another. A window is about 10 MiB at most,
and about 1 MiB once all open files together hold 64 MiB or when nobody has read the file for 10 seconds. A download
that ends before the file's size is a read error, never a short file; one that lapsed while nobody read is opened
again once.

**Caching and limits.** A door's answer is kept in memory for 5 minutes (a state without a key for 30 seconds, so a
key added shows soon; a door that can't be reached for 5 seconds); Drive asks the door one question per person and app
at a time, and a request waits for it only as long as its own limit (then `busy`). A listing is used for 60 seconds
and leaves memory within a minute after that; only the sizes Drive had to ask for stay, for the next one to take from it,
up to two days. All of them together hold at most 4,096 listings, 200,000 items and about 32 MB, those used last. A change made through Drive drops it at once, and a listing or
answer fetched while a change or a reload happened is used once and not kept. A config reload that no longer lets the person see an app (removed, disabled, no longer
admitted, the app removed) drops both at once for new requests (a file already open finishes), and their SMB folder
goes. Each call to an app ends within 30 seconds; a download ends when nothing arrives for a minute, and an upload
goes on while it moves (it ends when nothing is taken for a minute; an app that has the whole file has 5 minutes to
answer). One page of a list is read up to 32 MiB, at most 1000 pages and 10,000 items a listing; sizes a list does not
give are asked 4 at a time for each person and app, for at most a minute, also when the reader has gone (a folder
someone waits for goes first). The pages and WebDAV wait for them; over SMB, which gives up after 30 seconds, the
folder opens after about 20 with the sizes told by then, and the others come into it as the app tells them. When the
list is read again, only new and changed files are asked for (by the declared `changed`; without one, every file is,
and shows the size known before until then). A list that is longer says so: the pages show what is there with "<app>
has more here than Drive shows" and the way to the app, and a zip or a copy of the whole folder is refused
(`app_too_many`), never made of a part. When a WebDAV app gives some items of a folder and says of others that it can't,
the pages show those it gave with a line that some could not be read, WebDAV and SMB list them, and a zip, copy or move
of the whole folder is refused (`app_unread`); one that says nothing of the folder itself is an error, never an empty
folder. WebDAV and SMB have no way to say so: a folder shows its first 10,000 items
there, and a WebDAV listing of a whole tree at once (`Depth: infinity`) shows a folder inside it that can't be read now
as empty (asked for itself, it answers an error). So nothing that deletes what it no longer finds, such as a mirror or
two-way sync, should run on the apps folder of a library that big. A zip whose file is cut off on the way breaks, so
the browser says that it failed. (An app's declaration should give `size` or `stat`; without them the size is unknown
until a download tells it, kept for 60 seconds: the pages show no size and send the whole file, so a player's next
request gets its part; a WebDAV listing shows 0 and a `GET` learns it; over SMB a listing shows 0 and opening the file
learns it; a file whose download tells no size answers an error over WebDAV and SMB, never an empty file. A download
that tells neither its length nor its end and stops before the size listed is an error everywhere. With no size listed
either, nobody can tell whether it is whole: the browser downloads it, but it is not copied or moved to Home, nor put in
a zip, `app_no_size`.) The rest of a
download that broke off (`If-Range`) is given only when the app says that the file is still the same; else the whole
file is. The size a download tells is the file's: when a file changed in the app since it was listed, the open file has
its new size, and its folder is read again. Several requests for one listing at the same time are one call to the app.
The apps folder's top asks each app's state for at most 5 seconds.

## Backups and updates

- Backups can hold every Home (the "Home folders" choice next to "Shared folders"); see
  [Control Panel](control-panel.md) for backups and restore.
- Shares and device passwords are in the box's settings (`config/drive`), not in the Homes. Restoring the settings, or a
  System update's rollback, brings back the shares as they were then: one stopped since is there again, so look at
  Shared by me after a restore. Restoring only a Home leaves the shares as they are now; each is served again when its
  item is in the restored Home with its mark, and is Not found otherwise, never attached to something else.
- Spine's update checkpoints treat `youeye-drive` as an optional platform container and the `ye-home-*` volumes like
  the shared folders. A System update never makes or replaces Drive while it is open; the first keeper pass after it
  commits does.

## Checking it

```
incus list youeye-drive
incus storage volume list default | grep ye-home-
incus storage volume snapshot list default ye-home-<person>
findmnt -R /var/lib/youeye/drive-versions
zfs list -o name,used,refquota | grep ye-home-
incus exec youeye-drive -- smbstatus -s /run/youeye-drive/smb.conf --json
```

From a computer on the home network: `smbclient //<domain>/<box> -U anna~1`, or a WebDAV client at
`https://<domain>/dav/`.
