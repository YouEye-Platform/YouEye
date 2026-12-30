# Diagnostics report

When something on a box goes wrong, the owner can build a **diagnostics report**: one `.tar.gz` file with the box's
state, its update and install records and its recent warnings, with personal data and secrets taken out. Nothing
sends it anywhere: the owner downloads it and sends it to whoever helps them. It replaced the local
usage statistics (route counters) in 0.6.21.

## Building one

- **Settings → General → Diagnostics report** (admins only): *Prepare report* builds it, lists every file with its
  size and the first 8 KB of what it holds, and *Download* saves that same file. The file is kept for 15 minutes,
  in memory only, then it has to be built again.
- **On the box:** `youeye support report` writes `youeye-report-<UTC time>.tar.gz` in the current directory (mode
  0600, never over an existing file); `-o FILE` names it, `-o -` writes to standard output. `--preview` prints the
  redaction rules and the start of each file instead.
- **The Spine API** (the socket, so the Control Panel or root): `POST /api/support/report` builds it, keeps it in
  `/run/youeye/support-report/` and answers `{id, size_bytes, file_name, expires_at, preview}`;
  `GET /api/support/report/<id>` downloads it (`404` once it expired or another was built); `GET /api/support/report`
  builds and streams one at once. One build runs at a time; a second request gets `409`. The Control Panel's routes
  are `POST /settings/api/settings/diagnostics` (admin and CSRF) and `GET /settings/api/settings/diagnostics/<id>`
  (admin).

A report builds in a few seconds (each part has 25 s; a part that takes longer is listed as failed and the rest is
still there). It is built in memory and written only to `/run` or where the owner asked: never on State or Data.

## What it holds

Under `youeye-report/` in the archive:

| File | What |
|---|---|
| `README.txt`, `manifest.json` | what this is; schema `youeye.support-report.v1` (fields are only ever added), when, which Spine, each file's size, sha256 and whether it was cut |
| `redaction.json` | how many of each kind of value were replaced, and the rules |
| `system/status.json`, `system/doctor.json`, `system/appliance-health.json` | `youeye status`, `youeye doctor --json`, `youeye appliance health` |
| `system/health-issues.json` | the Control Panel's health issue registry |
| `updates/core-update.json`, `updates/app-updates.json` | the System update's status and journal; the app-update journals |
| `install/first-deploy.json` | first deployment's progress and the boot bless records |
| `apps/apps.json` | installed apps, their install records and the latest install operations (failed ones are kept 14 days) |
| `incus/instances.json`, `incus/incus.txt` | each container's state and a short list of its config keys (no environment, no devices) |
| `storage/storage.txt` | `zpool status/list`, `zfs list`, State and Data use |
| `storage/disk-health.json` | `youeye storage health --json`: the pool's state, its last scrub and TRIM, each disk's health readings (serial numbers removed) |
| `network/network.json`, `network/network.txt` | the saved host network, the site settings that matter (no secrets), the YouEye Names state (no keys), a TLS probe of the box's own address; addresses and routes |
| `logs/*-warnings.txt`, `logs/*-recent.txt` | the last 7 days at warning and above (at most the newest 40,000 lines), and the last 500 lines, for Spine and its units (`youeye`, `youeye-first-deploy`, `youeye-core-update`, …), the Control Panel and YouEye ID, and the dashboard UI |
| `logs/system-warnings.txt`, `logs/platform-consoles.txt` | the rest of the host's warnings; the end of Caddy's and PostgreSQL's consoles |

Apps' own logs are not in it.

**Size.** At most 20 MB in all, and each file has its own cap (256 KB to 4 MB). A file over its cap is cut where it
matters least (a log keeps its newest lines) and says so: `[… N bytes cut here by the report's size cap …]` in
text, `{"truncated": true, …}` for JSON, and `truncated` in `manifest.json`. When the files together reach the
total, the last ones (the logs) are cut first.

## What redaction takes out

Redaction is always on (`spine/internal/supportreport/redact.go`, `redact_shapes.go`), on every file:

- **JSON** keeps booleans and numbers; a field named like a secret (`password`, `pass`, `adminPass`, `pwd`,
  `token`, `secret`, `private_key`, `accessKey`, `encryptionKey`, `signingKey`, `cookie`, `*_hash`, `salt`, …) loses
  its value; a field that names a person or the box (`username`, `email`, `site_name`, `domain`, `hostname`, `fqdn`,
  serial numbers, …) is replaced by a hash.
- **Text** (logs and the JSON's strings) loses: e-mail addresses; IP and MAC addresses (an IP becomes its class,
  `<ip-private:…>`, `<ip-public:…>`, `<ip-link-local:…>`, `<ip-cgnat:…>`; an IPv4-mapped `::ffff:a.b.c.d` is the
  IPv4 address; `127.0.0.1`, `::1` and `0.0.0.0` stay); JWTs, `Bearer`/`Basic` credentials, known token shapes
  (`hqk_`, `ghp_`, `sk-`, `yena_`, …), `token=`, `password=`, `pass=`, `secret=`, `accessKey=` (a quoted value whole, to its
  closing quote: `password: "correct horse battery"`; in a line cut before the closing quote, the rest of the
  line; a quote that closes the text around the name, as in `msg="empty token="`, opens no value), secret options given as the next argument (`--password x`), every cookie value after `Cookie:`/`Set-Cookie`
  (a quoted value whole, spaces and commas included, as in `a="x y"`; every cookie header on the line; each element of a JSON header list, also in a line cut before the list's `]`), session ids (`*session*=`, `*sid=`), `code=`/`state=`, passwords in URLs and PEM blocks; SSH public keys
  and their comments (`carol@laptop`);
  the serial in `/dev/disk/by-id` names (`ata-<model>_<serial:…>-part4`; `zpool status` shows them); host names
  outside YouEye's own and well-known public services (`.box`, `.ai`, `.gg`, `.to` too; `.so` with three labels or
  more, so `libpam.so` stays).
- **Usernames in log lines** are hashed even when the report could not learn them: what follows PAM's `user=`,
  `ruser=` and `logname=` (a name typed at a failed sign-in, an account or not), sshd's `invalid user`, login's
  `FOR '…'`, `user=` elsewhere, the dashboard's `SSO login: "…"`, and the Control Panel's lines from before 0.6.21
  (`login for user "…"`, `User "…" logged out`, `… by <name>`), which stay in the last 500 lines for a while after
  an update.
- **Escaped text** (JSON or a command line inside a line) is redacted piece by piece between its `\n`, `\r` and
  `\t` escapes (never inside a secret's quoted value), and the name=value filters see through escaped quotes
  (`\"access_token\":\"…\"`).
- **The box's own names:** before it redacts, the report learns the usernames, e-mail addresses and display names
  of the box's people (YouEye ID, console access, host accounts), the site name, the domain, and the box's YouEye
  Name, and replaces each wherever it appears.

A replaced value becomes `<kind:8 hex>` (`<user:3fa2c1d9>`): the same value gets the same token within one report,
so a reader can follow one person or address through the logs, but the salt is random per report and never
written, so the token cannot be turned back or matched across reports. The fixture corpus in
`supportreport/redact_test.go` fails on any value that leaks; add a line to it for every new kind of log line that
carries personal data.

## Log lines

What the report collects is only as good as the lines the box writes:

- **Levels.** systemd gives a unit's output the level info unless a line starts with a syslog priority. Spine
  (`spine/internal/logging`), the Control Panel and YouEye ID (`control-panel/src/lib/log.ts`) and the dashboard
  (`ui/src/lib/log-levels.ts`) put `<3>` before an error line and `<4>` before a warning when they run under the
  journal, so `journalctl -p warning` shows them. Spine reads a line's level from its words (`ERROR`, `WARNING`,
  `failed`, `refused`, `cannot`, …); the Control Panel takes it from `console.error`/`console.warn`.
- **Op ids.** A Spine line that belongs to an operation ends in `op=<id>`: `op=boot-…` for the boot's convergence,
  `op=repair-…` for each steady-state repair, the update's request id for a core update, and `op=<command>-…` on the
  final `Error:` line of a command a unit runs (`youeye boot first-deploy` → `op=first-deploy-…`). A failed
  Control Panel operation logs `rid=<id>` and answers `request_id` with the same id (`apiFailure`,
  `logOperationFailure`), so what the owner saw can be found: `journalctl | grep rid=<id>`.
- **No one in clear.** Sign-in, sign-out, SSO and admin-action lines name a person as `user:<8 hex>` and a client as
  `private:<8 hex>`/`public:<8 hex>` (`who()`, `addr()`: salted per process, so stable until the Control Panel
  restarts); the dashboard's sign-in and sign-out lines too (`ui/src/lib/log-levels.ts` `who()`); a market's address is logged without credentials or query (`safeUrl()`).
- **Short.** An error object is logged as `Name: message (code)`, without its stack or the body it carries; an
  upstream body is cut to its first line and 200 characters, and any line to 2 KB.

## Evidence that is kept, and bounded

- **Install operations** (`/var/lib/youeye/networks/operations/<app>.json`, `install-tracker.ts`): a finished one
  goes after 24 hours, a failed one after 14 days, and at most the 50 newest failed ones are kept, so the report can
  still name why an install failed last week.
- **Journals:** Spine writes `/etc/systemd/journald.conf.d/50-youeye-limits.conf` (`SystemMaxUse=128M`,
  `MaxFileSec=1day`) into `youeye-control` and `youeye-ui` when its API service starts (after every Spine update),
  15 minutes later and daily; the host's journal keeps its own limits (`appliance/systemd/journald.conf.d`: 256 MB,
  files of one day). The same runs remove an archived journal file, on the host and in those two containers, once
  its newest entry is 14 days old (`spine/internal/cmd/log_retention.go`). journald's own `MaxRetentionSec` is not
  used: it deletes an archived file whole once its *first* entry is 14 days old, and a box updated from an older
  release has one file that ran for weeks, so the first rotation would take everything from before the update with
  it. For the same reason a container rebase takes `MaxRetentionSec` out of the journald drop-ins it carries.
- **Incus's logs** under `/var/log/incus` (on State): a file over 8 MB keeps its last 2 MB, marked `[… N bytes
  removed by YouEye's log cap …]`, and a container's directory over 16 MB loses its rotated files (`*.old`) first.
  Same schedule.
- **The SSH key audit journal** (`/var/lib/youeye-state/remote-access/audit.jsonl`) keeps its newest 500 lines once
  it passes 256 KB.

## Local usage statistics (removed)

Up to 0.6.20 the Control Panel and the dashboard could count page views into `telemetry.json` (off by default,
never sent). 0.6.21 removed the counters, their routes (`/api/telemetry/*`, `/api/v1/telemetry/*`) and the switch;
the first start of that Control Panel and UI deleted their `telemetry.json` files.
