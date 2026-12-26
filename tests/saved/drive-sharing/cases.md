# Sharing in Drive: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | The test of the small pictures of shared files gave the picture maker no time (`previews.wait` was not set): every one answered 503, the owner's too, and nothing was checked | api `with_me_test.go` TestSharedPreviewsAndRoom (each is a JPEG, made once for both) |
| Range review round 1 | An admin takes someone off a folder while Drive is starting: the new settings were written, Drive's reload failed, nobody was told and no later pass asked again, so the person kept the folder in the pages, over WebDAV and over SMB | control-panel `drive-keeper.spec.ts` "someone taken off a folder…" (the pass reports a problem, the next one reloads; also while an update is open, and when the Control Panel restarts in between) |
| Own review of the round-1 fixes | Drive started by itself while a pass was writing its settings or making older versions: starting it failed, and that Drive had not read the new settings was forgotten | control-panel `drive-keeper.spec.ts` "a Drive that started by itself while a pass was busy…" |
| Drive follow-ups | The owner saves a shared file from a program on their own computer, which writes a new file and puts it in the old one's place: the share ended, and nobody was told | api `shares_watch_test.go` TestShareGoesOnAfterItsOwnersSave, TestShareGoesOnAfterASaveOverWebDAV, TestShareGoesOnAfterARenameAndBack |
| Drive follow-ups | What is no save must not pass a share on: another file put there later, a rename or a delete on the pages, what Drive itself took away, someone else's save | TestShareEndsWithoutASave, TestSharePagesAreNoSave, TestShareEndsWhereDriveTookIt, TestShareAwayIsNotTheOwners |
| Drive follow-ups | A shared file moved over another shared one, then saved: its people have the new one, the other's don't | TestOneSharedFileOverAnother |
| Drive follow-ups | The household's folders `Bibliothèque` and `Vidéos` were not found by a Mac that sends a letter and its mark apart | api `library_test.go` TestLibraryNamesInBothForms |
| Documents follow-ups | The owner renames the folder of a shared file from a computer (or one further up, or twice) and saves the open document at once: the new file got no mark, and the other person lost the file | api `shares_watch_test.go` TestShareFollowsARenamedFolder (by rename and by delete and create) |
| Documents follow-ups | A renamed folder must give nothing away: someone else's file at the old place, a folder moved out of the Home | TestRenamedFolderGivesNothingAway |
| Documents follow-ups | A folder is moved to where Drive doesn't watch, minutes after the last search of that Home, then the file is saved | TestShareFollowsAFolderOutOfSight |
| Documents follow-ups | Drive starts again between such a save and the search: both files had the mark, and the next search took the share from everyone | TestOldVersionIsFoundAfterARestart |
| Documents follow-ups | A share that ended after a rename showed only as Not found, without "No longer shared" | TestShareReplacedInARenamedFolder |
| Documents follow-ups | 1,000 folders to watch: those with shared files come first | TestWatchedFoldersHaveTheSharedFilesFirst |
| Own review | A folder is moved to where Drive doesn't watch, a shared file in it is saved, and the folder is moved back before it was found: the share was lost; and a private file made there days later, under that name, was shared once the folder was renamed | TestShareFollowsAFolderMovedAndBack |
| Own review | The same folder still looked for, and the file saved twice with more than a minute between: the share was lost | TestShareSavedTwiceOutOfSight (one made more than a minute after the file was deleted stays private) |
