# The home: wallpaper and widgets

The home is the dashboard's first page (`ui/src/app/page.tsx`): a wallpaper with widgets on it. Each person has
their own; nobody else on the box sees or changes it.

## Show me around

After onboarding, a new person gets a short welcome on Home. **Show me** points out the apps, Drive,
Market and Settings, and the account and notifications. It tells an administrator that AI is set up in
Settings. Each person sees only the controls and apps available on their screen. On a phone, Search opens
the sheet with Settings and, for an administrator, the Market. On a computer the nine dots open the drawer.
If the apps are still loading, the welcome leaves out the number of stops. The dots on
each stop show how many there are. The light follows its target while a stop is open, also when an install ends and
moves the tiles, and a Drive tile below the edge of a short screen is scrolled into view first.

Use Next and Back or the right and left arrows to move. **Not now**, **Skip** and Esc leave a brief reminder.
Choose **Show me around** under your picture to see the walkthrough again. The same menu in Settings,
the Market and the apps opens Home at `/?walkthrough=1`. The page removes that parameter as it starts.

The dashboard records the first welcome per person in `users.walkthrough_seen_at` through the signed-in,
same-origin `POST /api/v1/me/walkthrough-seen`. The update sets it for existing people so they can start
the walkthrough from the menu whenever they want without an automatic invitation.

## Changing it

**On a computer:** the brush at the top left of the home (Edit home). A toolbar takes its place: **Add widget**,
**Wallpaper**, **Reset** and **Done**. Add widget and Wallpaper each open a gallery down the left side, under the
toolbar, one at a time; the home stays in view to the right. The pressed button shows which is open; pressing it
again, or Esc, closes it. Esc with no gallery open, or Done, ends editing. While editing, widgets can be moved,
resized and removed.

**On a phone:** hold an icon or a widget for about half a second (or Edit home in the account menu). A bar along
the bottom offers **Add widget**, **Wallpaper** and **Done**. Wallpaper opens a sheet over the lower part of the
screen, so the home above shows each choice at once; Add widget opens a taller sheet. Pull either sheet down by
its handle (or from its list at the top) to close it: Wallpaper's as Cancel. Tiles making room, a widget
taking its new size and a tile you let go of all glide into place with a spring, and a held tile lifts under your
finger; with Reduce Motion they move without the glide. Drag a tile to the screen's side to carry it to the next
page.

## The wallpaper gallery

A tap on a tile shows that wallpaper on the real home at once. **Done** saves it (one save), **Cancel** or Esc
puts the saved one back. Every tile is the wallpaper itself, moving, drawn at a lower rate than the home.

| Section | What it holds |
|---|---|
| **Live** | Moving patterns in the chosen colours. The ten newest are marked New: Aurora, Contours, Silk, Constellation, Liquid, Halftone, Horizon, Orbits, Ripples and Drift. Then Smooth Wavy, Flowing Lines, Flowing Ribbons, Flowing Dots, Dot Particles, Interactive Dots, Vertical Bars, Horizontal Bars and Sliding Ease. |
| **Time of day and weather** | Colours that follow the clock, from dawn to night: **Weather**, then Liquid, Aurora and Horizon in Time of day colours. |
| **Your own** | A tile that uploads a photo from the device, then the current photo. |
| **Plain colours** | Five still colours, the gentlest on a battery. |

Under the sections, for a live wallpaper other than Weather:

- **Colours:** Time of day or one of the ten colour sets (Purple, Blue, Green, Orange, Pink, Gray, Sunset, Ocean,
  Forest, Neon). The Live tiles redraw in the chosen colours.
- **React to mouse** (React to touch on a touch screen), on by default. On, the wallpaper follows the pointer and
  some answer a tap on the bare home (Ripples drops a drop, Halftone sends a ripple). Off, it ignores the pointer
  and taps. A tap on a widget, an icon or a control never reaches the wallpaper.
- **More settings:** Speed, Size, Strength, How much it reacts (while React to mouse is on), and **Turn off
  animation** (one still frame).

### Weather

The Weather wallpaper shows the weather at the default place in the **Weather app** on this box, else its first
saved place (rain, snow, clouds, a storm or fog over a sky that follows the time of day, with stars at night), and
asks again every 15 minutes while it is on screen. It needs the Weather app; the line under its tile says what it
shows or what is missing:

| The line | What happens | The link |
|---|---|---|
| "Rain at Home, from the Weather app" | the weather at the saved place | |
| No Weather app | a clear sky through the day | Get Weather (the Market) |
| Update Weather | an older Weather that cannot answer yet: a clear sky | the Market |
| Save a place in Weather | no default place: a clear sky | Open Weather |
| Weather isn't answering | the last answer stays for up to 3 hours, then a clear sky | |

The clear sky still follows the time of day, with sunrise at 06:30 and sunset at 18:30 (Weather's own sunrise and
sunset when it answers).

### Your own photo

A JPEG, PNG or WebP up to 20 MB. Its kind is read from the file itself, so a renamed file that is not a photo is
refused. It is stored with the person's assets on the box (so it is in backups). A person keeps their newest
photo (the gallery's Your photo) and the one their saved wallpaper shows; any other goes when a photo is uploaded
or a wallpaper saved, so a photo uploaded and then cancelled never takes the home's away. Only its owner can fetch
it; anyone else gets 404 for its address.

## The widget gallery

A search, tabs for where widgets come from (All widgets, YouEye, and each installed app, with counts) and every
widget drawn at one scale, so each shows its size on the home in proportion to the others. **On a computer** a
click adds the widget at the first free place on the home (a notice says so), or drag it from the gallery to where
it should go. Up to six app widgets run live in the gallery at a time, only while they are on screen. **On a
phone** each widget shows at its real size, with its sizes (Small, Medium, Large, Strip) to choose from, and Add.

**Drive** (`ui/src/components/widgets/drive-widget.tsx`) shows the person's Home in [Drive](drive.md) with the space
used of its limit, and opens Drive's pages. The dashboard asks only where Drive is (`GET /api/v1/drive`: the
address the Control Panel told it, `https://drive.<domain>`); the numbers come from Drive itself (`GET https://drive.<domain>/api/usage`,
with Drive's own sign-in, which the browser sends on the box's domain). Before the person has opened Drive once there
is no Drive sign-in yet, so the widget shows "Open your files" without numbers. The gallery draws it with sample
numbers.

## Live wallpapers and the battery

One frame governor (`ui/src/components/backgrounds/governor.ts`) runs every live wallpaper:

- at most 30 frames a second on a touch screen, with the canvas at most 1.5 times the screen's pixel size;
- nothing while the page is hidden, picking up where it stopped (All apps is a box over the home, so the wallpaper
  keeps drawing around it);
- a gallery tile at 20 frames a second, only while it is on screen, and never following the pointer;
- reduced motion (the system's setting or Turn off animation) draws one still frame.

Nothing turns a wallpaper off by itself apart from those two settings.

## Your apps installing

While the box installs apps (the ones picked during setup, [control-panel.md](control-panel.md#apps-picked-during-setup),
or ones added from the Market), an admin's home shows **Your apps**: one status line ("Installing Immich. Then
Jellyfin and Vaultwarden. 1 of 3 ready."), a tile per app (Waiting, Installing with a spinner, Open once it is
done) and, for an install that failed, "Couldn't install Kavita: <reason>" with a link to its Market page and a ×
that dismisses it (remembered in that browser); installing the app again clears it too. When the queue holds the next install, the line says why: "Waiting
for the backup to finish", the system update, the server finishing its start, or an address change. On a phone the
row sits above the pages, so no tile is covered (the pages get the room left and scroll down to their last rows while
it shows; every tile keeps its place), and a long row scrolls in itself; on a computer it is a card in the bottom right
corner. It is hidden while editing the home, and goes once nothing waits or runs and no failure is
left: installed apps are then normal tiles and in the drawer. Members see nothing of it. Updates are not shown
here (they have their own pages in Settings).

## For developers

| What | Where |
|---|---|
| The saved wallpaper | `background` in the person's `user_settings` (`{type, settings}`; every writer there changes only its own key, `setUserSetting` and `removeUserSetting` in `ui/src/lib/db/queries/settings.ts`). `GET`/`PUT /api/v1/settings/background`; an unknown type is refused (`400`). Readers accept everything earlier releases saved (`normalizeBackground` in `ui/src/components/backgrounds/background-config.ts`). |
| Saved fields | `type` `animated` with `animatedStyle` (the ids above, `weather`), `animatedPreset` (a colour set), `timeOfDay: true` for Time of day colours (stored with the wallpaper's own colour set, so a release from before reads the row after a rollback; `savedBackground`), `customization` (`speed`, `scale`, `intensity`, `reactivity`, and `reactsToPointer: false` when React to mouse is off; missing means on), `disableAnimations`; `solid` with `solidColor`; `image` with `imageUrl`. |
| A wallpaper | a painter (`painter.ts`): `frame(t, dt)`, `resize()`, `click(x, y)`; it never listens to events or schedules frames. Register it in `index.ts` and `background-config.ts`, and give it a name and description in every language (`wallpapers.<id>` in `ui/messages/`). |
| Your own photo | `POST /api/v1/user-assets/upload` with `type=wallpaper` (`ui/src/lib/wallpaper-upload.ts`), served from `/user-assets/<person>/wallpaper-…` to its owner only. |
| The weather | `GET /api/v1/home/weather` asks the person's Weather app for `current-conditions` at its `/api/inter-app/provide`, with a one-use ticket (`X-YouEye-Inter-App-Ticket`, one minute) that the app redeems at `POST /api/apps/v1/inter-app-ticket` with its app credential to learn whose request it is. An app that does not know the request (`400 Unknown request_type`, or `401` from a Weather that cannot take a ticket) counts as an older Weather. The app is found through Caddy's admin API (`ui/src/lib/caddy-upstreams.ts`). |
| The install row | The Control Panel sends a snapshot of its app queue (`control-panel/src/lib/ui/install-queue.ts`) over the UI bridge to `POST /api/v1/apps/install-queue` (bridge token only; an app's headers with it are refused) on every change of the lane (`onAppLaneChange` in `lib/market/app-queue.ts`: queued, started, ended, held or let go), after an app is removed, and once at its start; a failed send is logged and sent again 30 seconds later (up to ten times), and never touches a job. The snapshot (`youeye.install-queue/1`): install and bundle jobs that wait or run and those that ended in the last hour (an app removed since its install is left out), each with id, app id, name, the Market picture as a data URL under 64 KB (from the official Market; bundles have none), state, place and a short error, plus `blockedBy`. The dashboard keeps the newest one in memory (a snapshot of the same Control Panel run, `bootId`, with a lower `revision` is ignored; one of another run always replaces it; a dashboard restart forgets it until the next change) and `GET` serves it to admins (members 403, `ui/src/app/api/v1/apps/install-queue/route.ts`); `?boot=&revision=` of the snapshot the home has answers `{unchanged: true}` without the pictures. The row (`ui/src/components/dashboard/install-queue-row.tsx`, its view in `ui/src/lib/apps/install-queue.ts`) reads it when the home opens or comes back into view, once more 40 seconds after it opens (picks queued at the hand-off arrive a moment later), and every 5 seconds only while it shows, or after the dashboard restarted while it showed, until the Control Panel has sent the queue again; an older answer than the one it has is ignored; an install that ends sends `youeye:home-apps-changed`, and the phone's home reads its apps again. |
