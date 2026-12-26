# New documents and the text editor in Drive: saved cases

| Round | Counterexample | Test |
|---|---|---|
| First build | An office app called a new docx, xlsx or pptx damaged: a zip entry that is stored, with its size only after it, is refused by LibreOffice | api `blank_test.go` TestOfficeFilesAreWhole (no entry's size follows it) |
| First build | A new document saved for the first time left its empty version in the trash; one changed by a byte must still be kept, also after a restart and by another person | api `documents_test.go` TestBlankLeavesNoTrash |
| First build | Two requests for one name at once: one file, the other is told that the name is taken | api `documents_test.go` TestNewDocumentsAtOnce |
| First build | A menu opened from the keyboard did not have its first row focused: it was still hidden when the focus was set | control-panel `drive-new-sidebar.browser.mjs` "New by keyboard…" |
| First build | A text file from an older Windows computer became UTF-8, or lost letters, when it was saved | control-panel `drive-web-textfile.spec.ts`; `drive-new-sidebar.browser.mjs` "an old Windows file…" |
| First build | A save whose answer was lost was taken for somebody else's change | control-panel `drive-web-textfile.spec.ts` "a save whose answer was lost…" |
| Review | A new text file with another ending (`notes.md`) was made but not opened in the editor | control-panel `drive-new-sidebar.browser.mjs` "on a phone New is…" |
| Review | "Open with" after New had the keyboard behind it: the dialog before it gave the focus back too late | control-panel `drive-new-sidebar.browser.mjs` "New by keyboard…" |
| Review | A double click on a document opened "Open with", and its second click closed it again | control-panel `drive-new-sidebar.browser.mjs` "New by keyboard…" |
| Review | After "Save as UTF-8" the ways to read the file were still those of its old bytes, so picking one could garble it | control-panel `drive-new-sidebar.browser.mjs` "an old Windows file…" |
| Review | A save landed but its answer was lost; the text put back as it was opened then counted as saved | control-panel `drive-web-textfile.spec.ts` "a save whose answer was lost…"; `drive-new-sidebar.browser.mjs` "the text editor writes…" |
| Review | The connection broke and the browser sent the save again by itself: the person's own save was taken for somebody else's change | control-panel `drive-web-textfile.spec.ts` "a save the browser sent twice…"; `drive-new-sidebar.browser.mjs` "the text editor writes…" |
| Review round 1 | A file that mixes lone CR with LF: a line kept with CR before an empty line with LF became one line end, and the empty line was lost | control-panel `drive-web-textfile.spec.ts` "line ends stay…" |
