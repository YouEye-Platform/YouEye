# Title Studio

Title Studio is the editor for the server's title (styled lettering of the server name) and its icon (the
small mark that is also the favicon and app icon; settings call it the sticker). The same editor is used in setup, personal Appearance, admin
Branding, per-app branding and the greeting widget.

## The package

`packages/branding` (`@youeye/branding`) holds:

- the MyTitle renderer (`lib/render.ts`) and the editable design schema, `version: 1` (`lib/design.ts`);
- 49 local fonts with glyph coverage data (`lib/font-coverage.json`) and 1,512 Phosphor symbols (`lib/icons.json`);
- the editor, one step at a time: `Studio.tsx` (`TitleStudio`) shows the title step (`creative/TitleBuilder.tsx`),
  then the icon step (`creative/IconPick.tsx`: eight icons made for the name; its sheet **Choose myself**,
  `creative/IconParts.tsx`, sets picture, shape and colours; what both offer is in `creative/icon-options.ts`);
  `creative/starter.ts` draws a first design (the name setup suggests, or a curated one from
  `creative/server-names.ts`, with a look made for it), which setup opens on
  (`control-panel/src/lib/setup/starter-title.ts`);
- `Sheet.tsx`: the sheet (phone) or dialog (wider) both use, also for the pictures of people;
- `resolveTitle` (`appearance.ts`), the shared rule for which title a person sees;
- its own translations (`messages/`, five languages; see [localization.md](localization.md)).

Source pin, licences, notices and asset hashes are in `legal/mytitle/`. The editor CSS is scoped to
`.mytitle-scope`, so it does not change the host app's styles.

## How a design is stored

- The dashboard owns branding (`ui/src/lib/db/queries/branding.ts`, table `system_settings`). The shared title is
  `site_name` plus `site_name_style`.
- A Studio design is saved as `site_name_style.mytitle` (the version 1 document) with `mytitleRevision`.
- `site_name_style` can also hold only CSS fields (font family, size, weight, colour, gradient, shadow, transform,
  per-character shape). Readers render such a style as it is (`ui/src/components/layout/site-name.tsx`). Every
  editor now opens Title Studio (`WordArtPickerInline.tsx` just wraps it); opening an old CSS-only style does not
  convert it, and saving stores a `mytitle` document.
- `site_name_style.showHeaderLogo` (admin setting **Show sticker beside the title** in Branding, off by default)
  shows the sticker in the header. It is separate from the design and applies even when a person has their own
  title. The sticker is the favicon either way.

## Saving

1. The dashboard validates the document and checks that the chosen fonts cover every character.
2. It renders immutable files: light and dark title SVGs and icon PNGs, named after the revision
   (`ui/src/lib/mytitle-assets.ts`). The revision is the SHA-256 of the renderer revision plus the prepared
   document, so a renderer change gives a new revision.
3. It writes the document and the active file references in one transaction, under a branding advisory lock.

- Save requests carry `expected_revision` (null when the current style has no revision). A competing save gets
  `409`. Repeating an identical save is safe.
- Generated files live in persistent branding storage, not in the app bundle. A failed write or transaction leaves
  the previous design active. Unreferenced files may stay behind after a failure; delete them only after checking
  that nothing refers to them. Never delete the previous active files when publishing a new design.
- Uploaded sticker images: PNG, JPEG or WebP, at most 2 MB and 4096 pixels per side. An unreadable file shows a
  retryable message and keeps the current mark.

### A new server name

The server's name is not the dashboard's alone: YouEye ID (its name and pages), the apps (`YOUEYE_SITE_NAME`) and the
CLI read `site_name` in `youeye.yaml` (YouEye ID's name `<server name> ID` follows a rename unless the owner gave it
another; the server's Title Studio page also sets YouEye ID's name, see [youeye-id.md](youeye-id.md#its-name)). The shared Title Studio (Settings → General → Server name and title, and the
branding page the dashboard opens) saves through the Control Panel's `PUT /api/ui/branding`, which renames the
server everywhere when the design's name differs from `youeye.yaml`'s (`control-panel/src/lib/ui/server-name.ts`,
see [control-panel.md](control-panel.md)); the editor says before saving that apps restart to show a new name. The
dashboard's own `PUT /api/v1/branding` refuses a new name with `409` and says where to rename the server; a save
that keeps the name is its own as before.

## Personal titles

- A person can have their own design (Settings → Appearance). It owns its text and lettering for that account
  only. Everyone else, and the public sign-in page, see the shared title.
- A personal style without its own `mytitle` keeps its styling but follows the server's name (`resolveTitle`).
- **Use server title** removes the personal override and shows the current saved shared design. An admin's unsaved
  draft is never shown as a default.
- `resolveTitle` is used by the dashboard, Timeline, Notifications and the header APIs, including the Settings
  bridge. Personal changes never change the shared branding or another account.

### The box's screen

The monitor on the box shows the server's logo too, also while the dashboard is down. It can't draw the SVG itself, so
the dashboard makes a picture (`ui/src/lib/screen-logo.ts`): `branding/screen-logo.png` in its data folder, transparent,
at most 2400×1000, in the dark colours, with the sticker above it only when "Show sticker beside the title" is on. It is written
after every save that changes the branding and once at the dashboard's start. An old CSS-only style or a failed render
removes it, and the screen then shows the server's name in plain letters. Neither fails the save.

## Where titles appear

- The box's own screen shows the server's logo above its address ([install.md](install.md#the-boxs-screen-tty1)).
- The dashboard and Settings previews render the saved vector design.
- YouEye ID's sign-in page uses the same renderer and local fonts, with escaped plain text if the artwork is
  missing.
- Icons and browser/PWA artwork use the immutable PNGs.
- Native app headers get validated outline artwork through their branding CSS, so they need no fonts and no extra
  permission.
- Compact places fit the actual lettering bounds; the home's title widget has about the same footprint whatever the
  name's length, times the size the person gave it; the sign-in artwork stays in
  its centred box.

After a confirmed save or reset, open title views in the same document and in other tabs of the same origin
re-read their title (the notice carries no data; each view reads through its own authenticated API, no-store).
Focus, visibility and history navigation also refresh it. Failed saves announce nothing. No reload is needed.

### From the first paint

The server draws the title into the page, so it never appears in one look and then changes to another while the font
loads. `drawnTitle` (`@youeye/branding/server`) turns a saved Studio design into outlines, light and dark, and
remembers the last 50. The dashboard's pages pass them to the header and the home's title widget; `Brand` uses a
drawing only while the name and design are the ones it was drawn from, so a change in Title Studio shows at once with
the fonts as before. No title font is loaded for a drawn title.

- Settings and the Market ask the dashboard for the drawing (`header/title?page=` on the settings bridge) and wait at
  most 300 ms. After that, or when the dashboard is an older release, the header keeps an empty space of the same height
  until the title is known. When the dashboard does not answer at all, the header says what the page is (Settings, Market).
- The older plain titles (`FONT_CSS_MAP`) are text. `TitleFontPreload` asks for their font in the page's head.
- The title widget is shown once it has its size.

### The box's name in titles

Setup stores `YouEye` as the server's name when nobody picks one. A title never presents that as the box's own name:
`boxName` (`@youeye/branding/page-title`) answers `""` for it, in any case, and `headerTitle` puts what the page is
("Home", "Settings", "Market", in the person's language) in the header instead. Tab titles, the web app
manifests, the sign-in card and the address page of phone apps follow the same rule. New titles use these two, never
`site_name || "YouEye"`. The product's name stays where the product is meant: setup, About, YouEye
ID and YouEye AI. The home page's title widget is a picture of the stored name rather than a page title, so it shows
`YouEye` until the household picks a name.

### Readable on the page

A title that is not a Studio design has one colour or gradient for light and dark. Where it sits straight on the page
(`SiteName`'s `onPage`: the headers of the dashboard and Settings), `pageTitleInk` (`@youeye/branding/title-ink`) checks it
against the page's background in both. Where the contrast is under 3:1, it takes the header's text colour on that side
and keeps its own on the other; an outline changes with the letters. Title Studio designs bring a light and a dark artwork and are left alone.

## Editor behaviour

- Locks and Undo are editor state only; Undo keeps the last 20 changes.
- The monogram follows the name until the person picks their own letters or another mark.
- The icon step shows the current icon first, picked, and seven others in the title's colours and a few of their own.
  **Show others** keeps the picked one and replaces the rest. **Choose myself** opens a sheet with the parts; Cancel and
  Escape leave the icon as it was. Opening the step, or saving without a pick, changes nothing. In the sheet the
  colours start with the title's own (**Your title's colours**, and a dark version); any other colour pair is the
  icon's own.
- Save buttons stay visible while scrolling. Appearance waits for both the shared and the personal design before
  showing the editor, so a slow first response cannot overwrite typing; a failed first read offers Retry.
- Emoji look depends on the device's emoji font; the bundled fonts do not include colour emoji.

## Greeting designs

Greeting widget designs are saved with the account's widget layout. A full replacement is validated first, then
old rows are deleted and new ones inserted in one transaction, under a per-account lock. Invalid data or a failed
insert keeps the previous layout.

## Tests

- `packages/branding/tests/drawn-title.spec.mjs`: the server's drawing (outlines only, repeated ones once, used only
  for the title it was made from) and the plain titles' font files.
- `control-panel/tests/header-title.spec.ts`: what Settings and the Market do with a quick, late, older or failed answer.
- `control-panel/tests/title-first-paint.browser.mjs` (opt-in): frame by frame, the dashboard, Settings and the Market
  show one look from the first one with a title on it.
- `packages/branding/tests/`: renderer (font hashes, glyph coverage, refusal of executable uploads, unknown
  symbols, unknown versions and out-of-range values), title appearance, dashboard language rendering, catalogs in
  five languages; an exported SVG's `<title>` is the name alone.
- `control-panel/tests/setup-icon.browser.mjs` (opt-in): the icon step in setup, Settings and a widget: picking moves
  nothing, others come without the ones just seen, Cancel and Escape, the keyboard.
- `ui/tests/mytitle-renderer.spec.ts`: every title style the studio offers renders path geometry.
- `control-panel/tests/setup-starter-title.spec.ts`: a fresh box opens setup on a random curated name and look; a
  name typed before a retry, a saved design and one restored from a backup are kept; the owner's last name gives the
  suggested one in five languages.
- `control-panel/tests/title-appearance.browser.mjs` (opt-in): real Settings, header and widget components against
  a local fixture API (overrides, shared changes, reset, other tabs, failed saves, slow responses).
- `control-panel/tests/title-studio-gallery.browser.mjs` (opt-in): the studio with its own CSS. On a tablet a click
  away closes the open gallery, one press on Next below it reaches the icon step (the gallery closes on the click,
  not the press, so what was pressed does not move away first), and the top bar's title fits its place. On a phone
  the preview stays at the top while the page scrolls and Next at the bottom of a short screen (the builder clips
  with `overflow: clip`, which unlike `hidden` does not hold sticky parts inside it), with nothing out sideways.
- `ui/tests/integration/build-widgets.mjs` (opt-in): the greeting/widget replacement query against a disposable
  PostgreSQL schema.

These do not prove browser layout, first-run provisioning or installed updates; check those on a test VM.
