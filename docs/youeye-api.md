# youeye-api: the box's API for AI agents

youeye-api lets an AI agent (Claude Code, Cursor, any client of the Model Context Protocol) act for one person on the
box: it serves `https://<domain>/mcp`. The person pastes one prompt into the agent (Settings → Keys and access →
Connect an agent); the agent sets itself up from `https://<domain>/agents.md` and gives them a link where they sign
in and tick what it may do. A script uses a personal key; Settings → You → Keys and access lists both, with what each may do and what it did lately,
and Remove stops one at once. Source: `api/` (Go), YouEye ID's side in `control-panel/src/lib/identity/agents.ts`
([youeye-id.md](youeye-id.md#ai-agents)), Spine's in `spine/internal/apihost/`.

## Where it runs

- **Container.** `youeye-api`, an Incus OCI container made by Spine from the image youeye-id runs (the Control
  Panel's; the binary is `/opt/app/.youeye-runtime/youeye-api`, built with the Control Panel's image), static address
  `.19`, port 3005, 128 MiB. It has no state, no Incus certificate, no Spine socket and no data folder: only its own
  folder (`<State>/core/api/etc`, read-only at `/etc/youeye-api`) with `api.env` and three keys, and the people's app
  keys (the vault, `<Data>/vault`, read-only at `/var/lib/youeye-api/vault`; the Control Panel writes it). Spine
  makes the vault's folder when the Control Panel has not yet, with the owner of its parent and mode 0700. A
  youeye-api made before it mounted the vault is made again (same image) the first time Spine sees it.
- **Network rules** (`ye-api` ACL, default reject both ways): in, only port 3005 from Caddy (agents) and from the
  host (Spine's health check); out, only YouEye ID (`.18:3001`), the dashboard (`.15:3000`), the Control Panel's
  agent door (`.16:3000`, [Managing the box](#managing-the-box)) and TCP to the apps' networks (each lease's subnet in
  the Control Panel's `networks/ipam.json`, all private IPv4; none while it cannot be read), never their gateways (the
  host's own addresses there, refused before anything is allowed), for the apps' tools below. Spine writes a change
  within a minute, so an app just installed is reached within a minute. The address of each app comes from YouEye ID
  with each call, never from the agent.
- **Keys.** Spine makes three 64-hex keys once: `identity-token` (its copy is `api-token` in YouEye ID's folder, with
  `api-address`, the address YouEye ID accepts it from), `ui-token` (its copy is `agent-bridge-token` in the
  dashboard's folder) and `control-token` (its copy is `agent-door-token` in the Control Panel's folder,
  `/etc/youeye/agent-door-token`). Every side reads the key at each call, so a new key needs no restart. An
  independent copy drops them all on the copy before anything there starts, and Spine makes new ones: the source's
  keys reach nothing on the copy.
- **Spine keeps it** (`apihost.Ensure`, a minute after Spine's start, then every minute; five minutes after a
  failure), under the platform's lifecycle lock as ordinary work: never while a System update, a recovery or an
  independent copy holds the platform. Each run, the wait for the lock included, holds the platform's admission at
  most 40 s (plus up to 15 s to keep the new container or give the old one back): a System update asked for meanwhile waits up to 60 s for it, so a youeye-api that does not answer never keeps
  an update from beginning. One change at a time (`/run/youeye/youeye-api.lock`, also taken by the fresh
  install's step). It follows youeye-id: made when youeye-id exists, replaced when youeye-id runs
  another image (after an update commits, or a `youeye core try`), started when stopped, restarted when its env file
  changed. A replacement keeps the old container as `youeye-api-previous` until the new one answers `/healthz`, else
  gives it back. A fresh install makes it right after YouEye ID.
- **Never in the way.** youeye-api is not part of a System update: the update's checkpoint stops it with the other
  parts and gives its power state back, and an independent copy starts it when present. A box where it cannot run
  works on; only agents cannot connect. Spine's status of it (`running`, `starting`, `retrying` with the error,
  `absent` before YouEye ID exists) is at Spine's `GET /api/core/api` and in `/run/youeye/youeye-api.json`;
  Settings → Keys and access (the error text for admins only) and `youeye doctor` ("agent server", a warning at most)
  show it. Logs: `youeye logs api`
  and the support report.

## On every box, whatever its certificate

Caddy routes `/mcp`, `/mcp/*`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/*` and
`/agents.md` (`AGENT_API_PATHS`) at the box's apex to youeye-api on every box that has a domain, with or without a
YouEye Name (`agentApiDial` in `control-panel/src/lib/caddy/client.ts`). A path added by an update reaches a box whose
route was written before: the health monitor's pass puts a route back that lacks one of its paths, as it does a missing
route, so a box that had no route before an update gets it without a restart.

An agent refuses a certificate its computer doesn't trust. Neither Keys and access nor `/agents.md` ever tells anyone to
switch that check off. Settings → Keys and access knows which certificate the box shows at its
domain and at YouEye ID's address (`boxCertificate` in `control-panel/src/lib/agents/box-certificate.ts`):

- **A YouEye Name or Let's Encrypt** (`public`): every computer trusts it, so there is nothing to do.
- **The box's own certificate** (`own`; also while a YouEye Name shows it because its own could not be renewed): a step
  before the prompt lets the agent's computer trust the box. It has the certificate to download
  (`/settings/api/setup/ca-cert`), its SHA-256 fingerprint and, for Windows, Mac and Linux, the command that
  shows the downloaded file's and the one that trusts it, how to check it, and the box's address as DNS server for a
  computer that can't find the name.
- **An uploaded certificate** (`uploaded`): only its admin knows who trusts it, so one sentence says what a certificate
  error means, and what agents on Node.js need then.

In the last two the prompt tells the agent to stop at a certificate error and ask its person. It has to say so itself:
an agent can't read `/agents.md` before its computer trusts the box. What the agents need once the certificate is in
the computer's list, tried with Claude Code 2.1.354, Codex 0.178.0 and Gemini CLI 0.74.1 on Linux:

| Agent | Reads the computer's list | Its own setting |
|---|---|---|
| Claude Code | yes | `NODE_EXTRA_CA_CERTS=<file>` |
| Codex | yes | `CODEX_CA_CERTIFICATE=<file>` |
| Gemini CLI | with `NODE_USE_SYSTEM_CA=1` | `NODE_EXTRA_CA_CERTS=<file>` |
| Claude Desktop's bridge (`mcp-remote`) | with `NODE_USE_SYSTEM_CA=1` | `NODE_EXTRA_CA_CERTS=<file>` |

## /agents.md

`GET https://<domain>/agents.md` (`api/internal/server/agents.md`, inside the binary; also `HEAD`) is a page for the
agent, in English, as `text/markdown`, without a sign-in: whether it can reach the box at all (an agent in the cloud
can't), how each agent (Claude Code, Codex, Gemini CLI, VS Code, Cursor, Claude Desktop, any other) adds this MCP
server and starts its sign-in, that the person opens the link themselves on the computer the agent runs on, how to
check that it works and what to do when it doesn't. Only the server's own address is filled in: it holds nothing
about the box or its people, so anyone on the network may read it. It answers 503 while youeye-api has no address. Its commands are those the
dialog in Settings shows under "Set it up by hand"; `control-panel/tests/agent-connect.spec.ts` compares them.

## Signing in

1. The agent calls `/mcp` with no credential: 401 with `WWW-Authenticate: Bearer resource_metadata="https://<domain>/.well-known/oauth-protected-resource/mcp"`.
2. That metadata (RFC 9728) names the resource and YouEye ID as its authorization server; YouEye ID's metadata
   (`https://id.<domain>/.well-known/oauth-authorization-server`, RFC 8414) gives the endpoints.
3. The agent registers itself (`POST /oauth/register`, RFC 7591; a public client with return addresses on the
   person's computer, its reverse-DNS app scheme or a known agent's own word such as `cursor://`), opens the consent page in the browser with PKCE S256 and
   `resource=https://<domain>/mcp`, and the person signs in and ticks what it may do.
4. The agent exchanges the code for an access token (an hour; its audience is the `/mcp` address) and a refresh token
   (30 days, rotated at each use). A code works once: presented again with its verifier, the tokens its first use gave end.

A script uses a personal key (`yek_…`) instead, as `Authorization: Bearer yek_…`. A personal key never holds
`box:manage`: managing the box takes an agent signed in this way, whose tokens last an hour.

## Each call

- youeye-api asks YouEye ID (`agents.check`) about the credential at every request; nothing is cached, so a removed
  agent, a scope taken away or added in Settings, or a person turned off holds from the next call (the grant's
  scopes decide, not the token's `scope`). It refuses an `Origin` of another site,
  an unknown `MCP-Protocol-Version`, a body over 1 MiB (8 MiB for an agent that manages the box: app manifests and their
  setup files), and anything but a JSON POST (no server-to-client stream).
- Tools are made for the caller: a tool whose scope the grant lacks is neither listed nor callable. Every
  `tools/call` writes one activity line (`agents.record`: tool, the app and action a tool names, a short line of what
  it did, outcome `ok`, `error` or `refused`) before it answers,
  a refused one (no name, arguments that are not an object, a tool outside the grant) and a failed one too. When
  YouEye ID cannot take the line within 5 seconds it is lost and youeye-api logs it: the answer is not held back.
- A stop (a restart, a replacement after an update) lets requests under way finish, up to 10 seconds.
- **The introduction.** `initialize` answers `instructions` made for the caller
  (`api/internal/tools/introduction.go`), at most 2,000 characters: the box's name, whose account it is, the apps the
  agent may read, change (deleting included) and not use, whether it may manage the box, and where the person changes
  that. The apps it may not use are named only to an agent with `apps:read`. A long list is cut with "and N more:
  list_my_apps". When YouEye ID does not answer in 3 seconds, a general text goes out and `initialize` succeeds all the
  same. Agents read it once, when they connect; `whoami` has the current state.
- **What is not allowed says so.** A call to a tool of an app the person did not allow, or to a tool that changes
  things in an app the agent may only read, is refused with the app's name and where the person can allow it (Settings →
  Keys and access → AI agents, or Personal keys). An agent without `apps:read` gets "unknown tool" for an app it was
  not given, as for one that does not exist.
- The person's own tools read only: `whoami` and `youeye_guide` (no scope), `list_my_apps` (`apps:read`: the apps the person may open, from
  the dashboard, each with `agentAccess`: `read`, `change`, `not-allowed`, or `no-tools` for an app that offers agents
  nothing now; left out when YouEye ID does not say), `list_my_notifications` (`notifications:read`), `list_my_timeline` and `get_timeline_entry`
  (`timeline:read`). The timeline's entries are encrypted with the person's timeline PIN: an agent reads them only
  when the person allowed it with the PIN, for one read, a set time or until they take it back
  ([youeye-id.md](youeye-id.md#timeline-entries-for-agents)); `list_my_timeline` filters by part, app, type and time,
  50 at a time, and `get_timeline_entry` reads one by id. Without that, `list_my_timeline` answers how many entries
  each part holds and whether it collects, with a hint on how the agent asks the person (where in Settings: under AI
  agents, or Personal keys for a personal key), and `get_timeline_entry` is refused with the same hint. The activity
  line of a read names the entries it returned; a one-time read that found nothing or failed says it was used up all
  the same. A date in `from` or `to` is a whole day in UTC. `whoami` says who the person is, the agent's scopes, its
  `apps` (id, name, `read` or `change`), `notAllowed` (with `apps:read`) and `changeIn`, where the person changes them;
  `youeye_guide` says how the tools are named, what to do when an app needs a key or a request waits for the person,
  and what to tell the person when something isn't allowed. The dashboard answers the others at
  `/api/agent-bridge/apps|notifications|timeline` (GET) and `/api/agent-bridge/timeline/entries|entry` (POST, with
  the wrapped key YouEye ID gave for this call) with youeye-api's key and the person's YouEye ID, as that person.
  The key is what lets a request in (the dashboard compares it); Caddy also strips `X-Agent-Bridge-Token` from every
  request from outside, so a key that leaked still reaches nothing from the network.

## Apps, as the person

An agent can also work in the person's apps that offer it (the manifest's `api.tools` and `api.mcp`,
[app-manifest.md](app-manifest.md#tools-for-ai-agents); Source: `api/internal/apptools/`):

- **Which apps.** The person ticks them, each "Search and read" or "Also make changes" (offered when the app has a
  change tool or an MCP server), on the consent page or in Settings → Keys and access for an agent or a personal key.
  At every `tools/list` and `tools/call` youeye-api asks YouEye ID (`agents.apps`): it checks the credential again and
  answers the grant's apps that are installed, offer agents something and that the person may open now (the app's
  admission), with their address, sign-in and tools (a `tools/call` asks only about the app it names). A change tool
  is listed and callable only with change access. When YouEye ID cannot answer, the apps' tools are left out of that
  answer and youeye-api logs it (the box's own tools still work); a call to a tool of an app the grant holds then
  says to try again in a minute.
- **Tools.** `<app id>__<tool>` for each manifest tool and each tool of the app's own MCP server (read by its
  `readOnlyHint`), and `<app id>__needs_key` for an app with only an MCP server while the person has no key there.
- **The person's key.** For `provision: setup` or `manual`, the person's vault entry for the app
  (`<vault>/<app>/<person>`, read at each call; one marked refused counts as none); the tool tells the agent to have
  the person press Make key in Settings → Keys and access when there is none. youeye-api never makes a key. For
  `provision: identity`, YouEye ID signs a token of 5 minutes for the app's own client with each call. The agent's
  own token or key never reaches an app.
- **The call.** HTTP to the app's own address, 30 s at most, redirects never followed, no proxy; the answer to the
  agent is cut at 100 KiB. Each call is one activity line with the app (`agents.record`), refused and failed ones too.
- **Limits.** youeye-api cannot write the vault, so a key's "Last used by" in Settings does not name agents yet.

## Scopes

| Scope | What | Offered |
|---|---|---|
| `apps:read` | the apps the person may open | yes |
| `notifications:read` | the person's notifications | yes |
| `timeline:read` | the size of the person's timeline; its entries only when the person allows them with their PIN | yes |
| `box:manage` | managing the box ([below](#managing-the-box)): an admin's agent, from the home network | to admins, apart, unticked, marked powerful |

A grant also holds per-app access (`apps`: app id → `read` or `change`) and an expiry; the apps need no scope.

## Managing the box

An admin's agent that holds **Manage the box** (`box:manage`) installs, updates, starts and stops apps, reads their
status and redacted logs, checks and asks for the YouEye update, lists and starts backups, lists the people, and
checks and tries app manifests it writes. Source: `api/internal/admintools` (the tools),
`control-panel/src/lib/agents/` (the door, the actions, the requests).

**Who.** The consent page and Settings offer the scope only to an admin, apart from the others, unticked and marked
powerful; a personal key never holds it. youeye-api lists and runs the tools only when the caller is an admin now (read
at the check), signed in as an agent (not a key), with the scope on its grant, **and** calling from the home network:
the address Caddy forwarded (the last `X-Forwarded-For` entry) is a private IPv4 address (10/8, 172.16/12,
192.168/16), IPv4 link-local, or IPv6 unique-local or link-local. Loopback (Caddy could not see the client), 100.64/10
and public addresses are refused. Everyone else does not see the tools. The door also refuses the box's own addresses
(its host addresses and its bridges, where the core containers and the apps live): an app on the box reaching the
box's Name is not a person on the home network. A box whose networks cannot be read lets no agent in (503).

**The door.** youeye-api still has no Incus certificate, no Spine socket and no shell. Each tool is one action of
the Control Panel's agent door, `POST /api/internal/agent-admin/<tool>` (`lib/agents/door.ts`), which answers 404
unless the request came straight over the container network (not through Caddy) from youeye-api's address, and then
checks youeye-api's key (`Authorization: Bearer <control-token>`), the agent's address (`X-YouEye-Agent-Client`, the
same home-network rule) and the agent's own credential (`X-YouEye-Agent-Credential`) at YouEye ID again: valid for
this box's `/mcp`, an agent's, its person an admin now, its grant holding `box:manage` now. Only then does it run the
action, as that admin would in Settings: inside the call, the Control Panel's session is the admin's
(`authMethod: 'agent'`, `lib/auth/agent-session.ts`), so the action passes through the same routes and checks
Settings uses. The session ends when the action does. The list of actions is fixed (`lib/agents/admin-actions.ts`,
the same names as the tools, `lib/agents/box-manage-tools.ts`); an unknown one is 404. An answer is picked field by
field: no secrets, no credentials, no container addresses. Arguments are at most 8 MiB. youeye-api waits up to 120 s
for an action (an install's image check, a backup's start).

| Tool | What | Hint |
|---|---|---|
| `list_market_apps` | the apps the box can install (markets, Added apps, drafts), 50 at most, `query` to search | read |
| `list_box_apps` | the installed apps: version, update, health, source | read |
| `app_status` | one app: running or stopped, health, each container | read |
| `app_logs` | its last 1–500 lines per container, redacted (Spine's `GET /api/apps/logs`: first the app's secret files, the owner's values for the inputs its installed manifest marks secret (the copy the box froze at install or update, never one the app serves) and its sign-in client's secret, by value, wherever and however encoded they appear (6 characters or more; plain inputs such as a folder stay; when YouEye ID does not give the client's secret, no logs and an error that says so); then the support report's redaction, then the secrets an app prints in words, "password is …", `key=…`, `credentials admin:…`, `SECRET_KEY_BASE …`, `"DB_PASSWORD":"…"`, an app's service credential; plain words stay. Any other secret of letters only in the middle of a sentence cannot be told from a word, so it may stay) | read |
| `install_app` | queue an install (a job); one the Market would ask the person about **asks** ([below](#waiting-for-the-person)) | changes |
| `update_app` | queue an app's update (a job); one the Market would ask about **asks** | changes |
| `start_app`, `stop_app` | start or stop an app | changes |
| `check_job` | how an install or update goes | read |
| `uninstall_app` | **asks** to remove an app (`delete_data` to delete its data) | destructive |
| `check_youeye_update` | the installed release, the one on offer, an update under way | read |
| `start_youeye_update` | **asks** to update YouEye to the release on offer | destructive |
| `check_request` | whether a request was allowed, denied or expired, and how it ended (its own agent's only) | read |
| `list_backups` | backups set up, drives, the latest points, one under way | read |
| `run_backup` | Back up now, with the recovery key the box keeps (refused when none is kept) | changes |
| `list_people` | username, name, admin, active, last sign-in (no email) | read |
| `validate_app_manifest` | the box's parser and the market generator's findings for a `youeye-app.yaml` and its setup files | read |
| `try_app_manifest` | save it as a draft (a test app of the box's own, `file:<id>`), with the warnings the Market shows; `install` **asks** to install or update it | changes |

Not offered: restoring a backup, removing a person, changing settings, files, commands. Inputs an app asks for at
install are given in the Market; an agent passes no secrets.

<a id="waiting-for-the-person"></a>**Waiting for the person.** `uninstall_app` and `start_youeye_update` run
nothing, and neither does an install or update the Market would ask the person about: an app not from a market (added
by address, from a file, a draft), a publisher the box does not trust, setup files that run inside the app's containers
(new or changed ones at an update), and every update of an app installed by address or from a file. The agent never
answers those questions itself (the tools take no such argument). They answer at once with a request id
(`waiting_for_approval`; for `try_app_manifest` with the draft it saved under `result`) and send the person a
dashboard notification, "Your AI agent Claude Code wants to uninstall Jellyfin" (the agent named itself, so the title
says whose agent asks), whose link opens Settings → Keys and access → the request, with **Allow** and **Deny**. The AI agents
section lists the requests that wait. A request expires after 10 minutes; an agent keeps at most 5 waiting. Only the
person it asked answers it; Allow checks again that they are an admin and that the grant still holds `box:manage`,
then runs the action as them in the background (the YouEye update: only the release the agent asked for, a stage
Spine answers with a 5xx sent again with the same ids, at most three times; one that needs a restart is prepared, and
the person finishes it in Settings → System → Updates). An install or update the person allowed is queued with their
answers to the Market's questions, for the manifest they were shown: its digest is kept with the request and goes
into the job, which checks it again at its turn and installs that manifest or nothing (`app_changed`). An update asks
for the manifest the app's address or file gives at that moment (its version and setup files); setup files are
allowed only when the person was shown some. `check_request` then names its `job` for `check_job`. Settings shows the
version, where it comes from, the app's id beside a name the app gave itself, and what the Market's dialog would say:
not from a market, its setup files, its images, the home network, the ports and USB devices it takes, and the
household folders it sees or changes, with what the installed app has ([market.md](market.md#household-folders)); Allow
lets it have those, and never one it was not shown. An install or update whose household folders are refused asks nobody:
the agent reads why (`folders-refused`). `check_request` reads the outcome: `waiting`, `denied`, `expired`, `running`, `done` or `failed`. Requests are kept in the Control Panel's
state (`agent-requests.json`, a week after they end); one running when the Control Panel restarted ends `failed`.

<a id="drafts"></a>**Drafts.** `try_app_manifest` checks the manifest with images (refused when invalid), then saves it as the app's
draft: an entry of the box's own file apps (`file:<id>`, shown as source "Draft" in the Market), which replaces the
app's earlier draft and keeps its image as an earlier one. A person's own app file of that id is never replaced, nor
a draft whose install waits for the person or runs. Its image comes from its registry. Nobody checked a draft, so its
install or update always waits for the person; an app installed from a market or by address is not replaced (another
id, or remove it first). A draft saved over an installed one changes nothing that runs: the app keeps its version,
the Market offers no update (`updateBlocked` `draft-needs-request`), the nightly updates skip it and a plain Update is
refused. Only `update_app` (or `try_app_manifest` with `install`) asks the person, and their Allow installs the draft
they were shown, by its digest (an admin's own update call that names that digest, `expectManifestDigest`, does the
same). A draft must have a newer version than the installed one: `update_app` for the same or an older version is
refused (`not_newer`) before anyone is asked.

**Activity.** Every call is a line in the agent's activity (Settings → Keys and access → AI agents → Details →
Lately), with what it did ("queued the update of Jellyfin", marked Manage the box); an Allow, a Deny and the end of an
allowed action are lines too. Admins see every agent's lines in **Settings → System → Agent activity**
(`GET /api/agents/all-activity`, 100 at a time).
