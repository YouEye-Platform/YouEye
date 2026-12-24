# Open with: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | Bob opens a document shared to edit in an office app; the share becomes view only. His LOCK was still taken (200) and kept Anna, whose file it is, from saving in another app (409) | api `open_meets_test.go` TestLockEndsWithTheShare (LOCK, REFRESH_LOCK and UNLOCK → 401, Anna's save → 204) |
| Range review round 1 | Bob locks while he may edit, then the share ends: Anna's save was refused (409) for up to 30 minutes | TestLockEndsWithTheShare (→ 204, and she can lock it herself; while she edits it in the same app, the lock stays) |
| Range review round 1 | An office app's manifest could not be read for a moment: the app counted as one that opens no files, and lost its way to Drive until a later pass | control-panel `app-egress-home-network.spec.ts` "an office app whose manifest can't be read now…" |
| Drive follow-ups | Drive and the office app start again together with a document open: the app came back with a new lock and was refused for up to 30 minutes | api `open_test.go` TestWopiLockOfARestartedApp, TestWopiLockWhileReplaced |
| Drive follow-ups | The same on the page: the app said that it can't get the file, and that stayed until the person opened it again | control-panel `drive-web-openwith.spec.ts` "an app that gave up is opened again once…", "an app that can't reach Drive yet…" |
| Review of the follow-ups | An app opened again says that it is there, then never whether it has the file: the page said "opens again by itself" for ever | "an app that is there, but never says whether it has the file…" |
| Range review round 1 | The app had the document while Drive paused before the next try: it was opened again under the person's hands, and what they had just typed could go | "an app that has the file after all is left alone, whatever was about to happen" |
| Range review round 1 | The same while Drive was being asked whether the file is still open | the same test (every answer: the same run, another one, 404, 502) |
| Range review round 1 | Every try was used up and the app had the document then: the line "could not open" stayed | the same test (its last part) |
