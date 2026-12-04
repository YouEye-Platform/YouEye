# Release notes on the box

A box shows what changed in a release itself, in the signed-in person's language: under an available update, after
an update, and as a history. The text comes from one small file per channel, `notes.json`, published beside the
channel's `index.json` ([releases.md](releases.md#channel-index-no-release-listing)). It is a separate file: boxes
from before it never read it, and the release documents and the channel index are unchanged.

## The file: `youeye.release-notes.v1`

```json
{"schema":"youeye.release-notes.v1","channel":"stable","published_at":"2026-12-10T09:00:00Z",
 "lines":[
   {"line":"0.6.22","version":"0.6.22","sequence":1796700000,"published_at":"2026-12-09T09:00:00Z","internal_count":3,
    "notes":{
      "en":{"summary":"Release notes on your box, in your language.",
            "new":["Settings, System shows what's new before and after an update."],
            "improved":[],
            "fixed":["Checking for updates no longer waits for a slow release host."]},
      "de":{"summary":"Versionshinweise auf deiner Box, in deiner Sprache.","new":["…"],"improved":[],"fixed":["…"]}}}
 ]}
```

**Where:** asset `notes.json` of release `channel-<channel>` in the YouEye repository the box follows
(`<repository>/releases/download/channel-<channel>/notes.json`). For the official repository's `beta` and `stable`
channels a copy at `https://releases.youeye.me/v1/notes/<channel>.json` is tried first, as for the index
(`ReleaseNotesURLs` in `releasecache/release_notes.go`).

**One entry per line** (`X.Y.Z`), never per build:
- `beta` and `stable` carry each line as it was published; the text is frozen when the line reaches beta. A later fix
  (a typo, a new language) republishes the file, never the build.
- `alpha` and `dev` carry the line being built as a rolling draft: everything since the previous stable release.
  Lines that already reached stable carry their published text.
- `version` and `sequence` name the newest release of the line on that channel (`0.6.22-alpha.3` on alpha). Lines
  are ordered by `line`, numerically; release names are never compared ([releases.md](releases.md#ordering-line-then-sequence)).

**Fields:**

| Field | Rule |
|---|---|
| `schema` | `youeye.release-notes.v1`. Any other value makes the file unreadable. |
| `channel` | `dev`, `alpha`, `beta` or `stable`, the channel whose release the file is attached to. |
| `published_at`, `lines[].published_at` | RFC 3339 time. |
| `lines[].line` | `X.Y.Z`. Each line appears once. |
| `lines[].version` | A release name of that line (`X.Y.Z`, `X.Y.Z-beta.N`, …). |
| `lines[].sequence` | The release's sequence (its build's publish time in Unix seconds), at least 1. |
| `lines[].internal_count` | Optional, 0 by default: changes with nothing to tell a box owner. The box shows only their number ("plus 3 internal improvements"). |
| `lines[].notes` | Keyed by language code. `en` is required; every other language is optional. |
| `notes.<lang>.summary` | One paragraph, at most 400 characters; may be empty. |
| `notes.<lang>.new`, `improved`, `fixed` | Lists of at most 50 entries, each 1 to 300 characters. Missing means empty. |

- **Plain text only.** No Markdown, HTML or links: the box shows every string as text, exactly as written. No line
  breaks or other control characters.
- **Language codes** are those of the interface languages ([localization.md](localization.md), `shared/languages.json`):
  a lowercase language (`de`), optionally a script (`zh-Hant`) and a region (`pt-BR`, `es-419`).
- **Every language says the same thing:** each translation has the same number of entries in each list as `en`,
  the same versions and numbers, and keeps product and app names (YouEye, YouEye ID, Market, app names) untranslated.
  The publisher checks this; the box does not.
- **Limits:** the file is at most 1 MiB.
- **Nothing internal:** no plan or ticket numbers, host names or people's names. Changes that only matter to the
  people building YouEye are counted in `internal_count`, never described.

**Reading it is lenient**, so a later publisher can add to the format without cutting older boxes off (it stays
`v1`; later versions only add optional fields):
- unknown keys are ignored;
- a line that breaks a rule (no valid `en`, a version of another line, a missing sequence, text over a limit) is
  skipped, and the other lines stay;
- a language entry that breaks a rule, or whose code is not a language code, is skipped; the line keeps its other
  languages;
- only a different `schema`, a `channel` that is not one of the four, a missing `published_at` or a file that is not a
  JSON object makes the whole file unreadable.

`releasecache/testdata/release-notes.json` is a sample both readers (`releasecache/release_notes.go` and the Control
Panel's `src/lib/releases/release-notes.ts`) are tested with: two lines in English, German and Russian, an unknown
key, a language code that is not one, a language whose notes are `null` (not a language's notes, so it is skipped),
and two invalid lines (a version that is not on its line, and English notes that are `null`).

## How the box reads it

Spine fetches the file of the channel the box follows, as it fetches the channel index, and keeps the last good copy
on Data. A slow or unreachable release host never holds the Settings page: Spine answers from the copy and refreshes
it in the background. The Control Panel asks Spine (`GET /api/releases/notes`, [spine.md](spine.md)), never the release host.
Boxes that follow a channel without a `notes.json` show nothing about release notes.

## What the box shows

Settings, System is for admins, so release notes are shown to admins; each admin reads them in their own interface
language (`control-panel/src/lib/releases/release-notes.ts`, `src/components/settings-shell/release-notes.tsx`):

- **Language:** each line in the person's language, else its base language (`pt` for `pt-BR`), else English. A line
  not in the person's language says which language it is shown in ("Shown in English"). Adding an interface language
  needs no update of the box: once the file carries the new language, boxes show it
  ([localization.md](localization.md#adding-a-language)).
- **Under an available update:** a folded "What's new", closed until opened, with one block per line the update
  brings, newest first: the lines after the installed line up to the update's line, or, for an update within the
  installed line (dev, alpha, beta), that line's entry. Each block: "YouEye X.Y.Z", the summary, New, Improved and
  Fixed, and "Plus N internal improvements". Without notes for those lines there is no "What's new" at all.
- **After an update:** one quiet line "What's new in YouEye <version>" under the installed version, and a dot on the
  System item of the Settings navigation (sidebar and phone list, named "New release notes" for screen readers).
  Both appear only when the last update request committed to the installed version and the installed line has
  notes, and only until that person opens the line (or the history page; the dot goes at once, the opened line on
  their next visit): a fresh install, or a box that never updated, shows neither. Who has seen which version is kept per person in the Control Panel's data,
  `release-notes/seen.json`.
- **History:** Settings, System, "Release notes" (`/settings/system/release-notes`) lists every line up to the
  installed one, newest first. It says so when the channel has no notes, and when they cannot be loaded yet.
- No popups, dialogs or toasts. Notes are plain text: nothing in them is read as Markdown, HTML or a link.

The Control Panel reads them from `GET /settings/api/appliance/release-notes[?candidate=<version>]` (admins) and
marks them seen with `POST /settings/api/appliance/release-notes/seen` ([control-panel.md](control-panel.md#updates)).
