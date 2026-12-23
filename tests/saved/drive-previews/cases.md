# Drive previews: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Review round 1 | `THIRD_PARTY_NOTICES.txt` had a hand-written section for Drive's decoders; the file is generated from `legal/third-party-assets.json`, so the next run dropped it | `legal/third-party-assets.test.mjs` (the file is what the register gives) |
| Review round 1 | A good big picture waited for another one's turn past the 15 seconds, was stopped and then had no thumbnail for an hour | api `preview_test.go` TestPreviewRealLimits (turn held 17 s → 200, no mark), TestPreviewWaitIsNoFailure (turn never comes → 503, no mark; asked again → 200), TestPreviewLimitStartsWithTheTurn |
| Review round 1 | A worker killed for memory or time counted as "this file has no picture" for an hour | api `preview_test.go` TestPreviewStoppedIsTriedSooner (decoder killed → tried again in five minutes; decoder refuses the file → in an hour), TestPreviewRealLimits (a decoder that never ends is stopped with its worker) |
| Review round 1 | Next track pressed from the keyboard in the viewer, or a song that ended by itself, remade the player: the focus was lost | control-panel `drive-viewer.browser.mjs` "Drive's player: the focus stays on its controls from track to track" |
| Review round 1 | The grid left out the title and tags an app gives its file, which the list shows | control-panel `drive-viewer.browser.mjs` "Drive's pictures: … the grid says what an app says of a file" |
| Own review of the round-1 fixes | The viewer said "can't show this file" for a HEIC or TIFF picture when Drive was only busy (503) | the same test (first answer 503 → asked again, shown) |
| Own review of the round-1 fixes | With one player for all tracks, the last song's cover stayed under the next song's name until the new one was there; a cover refused with 503 was never asked again | control-panel `drive-viewer.browser.mjs` "Drive's player: a track that can't be played keeps the focus…" |
| Own review of the round-1 fixes | The seek bar had the focus and the next track couldn't be played (or the other way round): the focus was lost; Stop music lost it too | the same test, and "… stays on its controls from track to track" |
| Own review of the round-1 fixes | A disk's read error while a decoder looked at the file counted as "no picture" for an hour | api `preview_test.go` TestPreviewDiskError |
| Range review round 1 | Music playing, a sheet opened in an office app: the player lay over the bottom 65 pixels of the app (its sheet tabs), and on a phone it floated over the document while the page scrolled | control-panel `drive-viewer.browser.mjs` "Drive's player: with a file open in an app it has its own row…" (1280x800 and 390x844) |
