# Product screenshot provenance

The previous development captures were removed from the public-bound tree because their rendered contents could not be reliably audited for personal data and third-party material with the available source evidence. Their immutable file identities remain recorded in `legal/screenshot-inventory.json` for private traceability; the images themselves are not runtime dependencies.

Ordinary source validation checks the inventory schema and proves that each listed image is absent, so it works in shallow and filtered source checkouts. Maintainers with the complete repository history can additionally run `node legal/third-party-assets.test.mjs --verify-screenshot-history` to verify every recorded byte count and SHA-256 against its exact historical Git object. That strict mode fails if a commit or object is unavailable or does not match.

Public replacements must use synthetic accounts, neutral `example.test` domains, documentation-only network addresses where shown, and content created for the documentation capture. Review each replacement for personal names, email addresses, account avatars, private domains or addresses, machine identifiers, user-created content, and third-party media or marks. Record the capture version and approval here before committing it.

## README captures (`readme/`)

Captured on 2026-12-13 from a test box on release 0.9.0 (the stable release then), in Chromium with the Noto Color
Emoji font, the clock fixed at 10:24 (Europe/Lisbon), English. The box was set up for the capture only:

- People: two synthetic accounts, "Sam Example" (administrator) and "Robin Example". No avatars.
- The server is named "Home" in Title Studio.
- Notes: four notes written for the capture ("Weekend shopping", a checklist; "Garden plan"; "Holiday ideas";
  "Robin's birthday").
- Weather: the saved place is Lisbon; the weather is the live one at capture time. Weather data by Open-Meteo.com
  (CC BY 4.0).
- No photos, files, third-party media or app logos other than YouEye's own apps.

| File | What it shows | Size |
|---|---|---|
| `readme/home.png` | The home screen on a desktop browser (1280 × 800, light) with the greeting, clock, search, weather and notes widgets | 1600 × 1000 |
| `readme/phone-home.png` | The home screen on a phone (390 × 844, light) with the current weather, recent notes and four app icons | 780 × 1688 |
| `readme/notes.png` | The Notes app on a phone (light) | 780 × 1688 |
| `readme/weather-dark.png` | The Weather app on a phone (dark) | 780 × 1688 |

Each image was checked by eye for personal names, email addresses, domains, network addresses, machine
identifiers and third-party marks before it was committed; none show a domain or an address. Approved for
publication through the review of the change that added them.
