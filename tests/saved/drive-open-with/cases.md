# Open with: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | Bob opens a document shared to edit in an office app; the share becomes view only. His LOCK was still taken (200) and kept Anna, whose file it is, from saving in another app (409) | api `open_meets_test.go` TestLockEndsWithTheShare (LOCK, REFRESH_LOCK and UNLOCK → 401, Anna's save → 204) |
| Range review round 1 | Bob locks while he may edit, then the share ends: Anna's save was refused (409) for up to 30 minutes | TestLockEndsWithTheShare (→ 204, and she can lock it herself; while she edits it in the same app, the lock stays) |
| Range review round 1 | An office app's manifest could not be read for a moment: the app counted as one that opens no files, and lost its way to Drive until a later pass | control-panel `app-egress-home-network.spec.ts` "an office app whose manifest can't be read now…" |
