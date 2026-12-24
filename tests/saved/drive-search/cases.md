# Search in Drive: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | `strasse` and `STRASSE` did not find `Straße.txt`, though capitals don't count: ß was left as it is | api `search_test.go` TestSearchFoldsSpecialLetters (straße, strasse, STRASSE, STRAẞE) |
| Range review round 1 | The Greek σ at a word's end (ς): `ΟΔΟΣ` did not find `Οδός.txt` | TestSearchFoldsSpecialLetters |
| Range review round 1 | "In this folder" looked for the words as typed: `cafe` and `budget cafe` did not find `Café budget.txt`, which "Everywhere" found | control-panel `drive-web-search.spec.ts` "In this folder finds what Everywhere finds…" |
| Drive follow-ups | `Thumbs.db`, `desktop.ini` and Office's lock file `~$plan.docx` were in the pages' lists, in search and in Recent | api `index_test.go` TestWhatProgramsLeaveBehind |
