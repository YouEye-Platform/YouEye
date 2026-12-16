# The home: wallpaper and widgets

The home is the dashboard's first page (`ui/src/app/page.tsx`): a wallpaper with widgets on it. Each person has
their own; nobody else on the box sees or changes it.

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

## Live wallpapers and the battery

One frame governor (`ui/src/components/backgrounds/governor.ts`) runs every live wallpaper:

- at most 30 frames a second on a touch screen, with the canvas at most 1.5 times the screen's pixel size;
- nothing while the page is hidden, picking up where it stopped (All apps is a box over the home, so the wallpaper
  keeps drawing around it);
- a gallery tile at 20 frames a second, only while it is on screen, and never following the pointer;
- reduced motion (the system's setting or Turn off animation) draws one still frame.

Nothing turns a wallpaper off by itself apart from those two settings.

## For developers

| What | Where |
|---|---|
| The saved wallpaper | `background` in the person's `user_settings` (`{type, settings}`; every writer there changes only its own key, `setUserSetting` and `removeUserSetting` in `ui/src/lib/db/queries/settings.ts`). `GET`/`PUT /api/v1/settings/background`; an unknown type is refused (`400`). Readers accept everything earlier releases saved (`normalizeBackground` in `ui/src/components/backgrounds/background-config.ts`). |
| Saved fields | `type` `animated` with `animatedStyle` (the ids above, `weather`), `animatedPreset` (a colour set), `timeOfDay: true` for Time of day colours (stored with the wallpaper's own colour set, so a release from before reads the row after a rollback; `savedBackground`), `customization` (`speed`, `scale`, `intensity`, `reactivity`, and `reactsToPointer: false` when React to mouse is off; missing means on), `disableAnimations`; `solid` with `solidColor`; `image` with `imageUrl`. |
| A wallpaper | a painter (`painter.ts`): `frame(t, dt)`, `resize()`, `click(x, y)`; it never listens to events or schedules frames. Register it in `index.ts` and `background-config.ts`, and give it a name and description in every language (`wallpapers.<id>` in `ui/messages/`). |
| Your own photo | `POST /api/v1/user-assets/upload` with `type=wallpaper` (`ui/src/lib/wallpaper-upload.ts`), served from `/user-assets/<person>/wallpaper-…` to its owner only. |
| The weather | `GET /api/v1/home/weather` asks the person's Weather app for `current-conditions` at its `/api/inter-app/provide`, with a one-use ticket (`X-YouEye-Inter-App-Ticket`, one minute) that the app redeems at `POST /api/apps/v1/inter-app-ticket` with its app credential to learn whose request it is. An app that does not know the request (`400 Unknown request_type`, or `401` from a Weather that cannot take a ticket) counts as an older Weather. The app is found through Caddy's admin API (`ui/src/lib/caddy-upstreams.ts`). |
