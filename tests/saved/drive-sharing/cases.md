# Sharing in Drive: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | The test of the small pictures of shared files gave the picture maker no time (`previews.wait` was not set): every one answered 503, the owner's too, and nothing was checked | api `with_me_test.go` TestSharedPreviewsAndRoom (each is a JPEG, made once for both) |
| Range review round 1 | An admin takes someone off a folder while Drive is starting: the new settings were written, Drive's reload failed, nobody was told and no later pass asked again, so the person kept the folder in the pages, over WebDAV and over SMB | control-panel `drive-keeper.spec.ts` "someone taken off a folder…" (the pass reports a problem, the next one reloads; also while an update is open, and when the Control Panel restarts in between) |
| Own review of the round-1 fixes | Drive started by itself while a pass was writing its settings or making older versions: starting it failed, and that Drive had not read the new settings was forgotten | control-panel `drive-keeper.spec.ts` "a Drive that started by itself while a pass was busy…" |
