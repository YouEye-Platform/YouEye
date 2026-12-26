# Add widgets and the server name's size: saved cases

All in `ui/tests/`.

| Case | Test |
|---|---|
| The gallery drew frames of its own, so a widget had a card there and none on the home | `widget-gallery.browser.mjs` "previews are drawn as on the home, light and dark", `widget-look.spec.ts` (each saved background, and none) |
| The clock's date and long server names were cut in their previews, as the widget measured itself after the preview's scale | the same test (a short name, "The Riveras", one of 30 letters, a Title Studio title) |
| A widget measured in a fallback font, or before its new size was drawn, kept a box of the wrong height | the same test (preview and home have one shape) |
| Search and the row of apps were squeezed or scrolled away on a small screen | `widget-gallery.browser.mjs` "by app, the search and the row of apps in reach" (1440x900, 1024x700, 390x844) |
| A live wallpaper ran once more behind the previews | "a live wallpaper is copied once, not run again" |
| One person's name or icon for an app reached another person | `apps-surfaces-own-looks.spec.ts` |
| Settings said "None" for a widget drawn with a card, or changed its look by Save alone | "the widget settings say what the home draws" |
| A corner drag moved the opposite corner, or a report of the title's size fought the pointer | `server-name-size.browser.mjs` (every corner, checked after each move) |
| Opening or editing a home saved by an earlier release saved a size or moved the title | "a home saved before opens and is edited without anything moving" |
| The title measured on a tilting phone tile while the home is edited came out too small | "on a phone its tile is a strip, and a Medium one has a larger title" |
| A clock fitted before its font came reported a height of no meaning, so opening a home saved it again | the same "a home saved before opens …" (nothing is saved) |
| The title was measured in another font while its font's stylesheet was on its way | "a title whose font is slow to come is measured, and saved, only in that font" |
| The same name got another size, depending on the size it had before | "a corner dragged out …" (back at the usual size it is what it was) |
| A clock on a card lost some pixels of its time and date | `widget-gallery.browser.mjs` "the widget settings say what the home draws" (its first check) |
| A title made bigger moved for good when the window was short | "a short window shows the title on the page and leaves its place alone" |
| Escape in Title Studio closed the whole settings; its sheet hung in the dialog; a finger on a card didn't scroll the list | `widget-gallery.browser.mjs` "a finger on a widget scrolls the gallery …" |
| The clock was cut while its side was held: its height followed only once the handle was let go | `widget-gallery.browser.mjs` "a clock stays whole at every step while its side is held …" |
| After a widget was dragged onto the home, the first Enter on its button did nothing | the same test, "the first Enter after a drag adds the widget" |
| A widget saved by an older version as Colour without a colour showed a blue the home didn't draw, and a click saved nothing | the same test, "a widget saved as Colour without a colour …" |
| A greeting with a title of its own, whose name (another script) or language changed since: an error or nothing instead of the greeting | `widget-gallery.browser.mjs` "a greeting's saved title is drawn whatever its name and language are now" |
