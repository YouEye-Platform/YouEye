# Usage: what every app and container takes, its log and its restart

- The numbers add up: an app's containers to the app, everything on a disk to what the pool says is used, also over a day, month or year with gaps in it.
- People's files are nobody's app: a household folder two apps use, a Home and a Time Machine folder are listed apart. The app's page names the folder and its size.
- An app's part of the shared database counts as the app's storage. Its processor and memory can't be told apart: a dash and the reason, never 0.
- An app that is off has empty cells and keeps its storage and its history. A stopped container is not "0%".
- A container that stopped, keeps stopping, doesn't answer or is missing is named in its app's row while the row is folded, and on the container's own row when it is not.
- A container nobody's record names, and a copy an update kept, have rows only while there are any. One in the default project says that System updates wait for it.
- No GPU: no column, no total, no chart. A driver without counters: a dash.
- A box whose Spine is older: every container is listed, and the page says the numbers come with the next System update.
- A new box: the numbers now, since when it counts, no invented line.
- A log never shows a password, a key or a stored secret, for apps, YouEye's own parts and unknown containers; no command runs in a container to read it. A log that can't be read again keeps what was shown and says so.
- A restart during the app's update, a System update or a backup is refused with 409 and says who holds it; a part of YouEye also while any other app is installed, updated, restored or removed. Only the chosen container restarts. A member and a request without the CSRF token are refused before anything is read.
- The disk warning needs a day of counts, comes once per disk, names what grew most of what is still there, ends by itself, and one that comes back within three days is not notified again.
- Rows keep their places while the numbers move. Choosing another column or period sorts again.
- Back leads from a container to its app, to Usage, to System, also after a reload; an address of an app or container that is gone says so.
- Nothing scrolls sideways at 390, 820, 1024 and 1440 px in any situation, also in German, and everything to tap is at least 44 px high.

| Round | Counterexample | Test |
|---|---|---|
| Building it | A log was open, Refresh failed: nothing was said | control-panel usage-page.browser, the log's part |
| Building it | Container names on an app's page were too low to tap on a phone | control-panel usage-layout.browser |
| Building it | A second disk was called by its Incus pool's name | control-panel usage "a second disk is called what its storage location is called" |
| Own review | The page was empty at the box's main address: its routes were missing from the web server's list | control-panel control-surface-api-routes |
| Own review | YouEye's parts could be restarted in the middle of an app's install | control-panel container-restart "409 for YouEye's parts while any app…" |
| Own review | A container that came and went within the day was named as what fills the disk | control-panel usage "what is gone by now did not fill the disk…" |
| Own review | A second disk's warning took the first one's place, and a notification that failed was never sent | control-panel disk-growth |
| Own review | While a year was being read, the day's growth stood there as the year's; a line went on through the time the page was hidden | control-panel usage-page |
| Own review | A box that started with a wrong clock would have deleted its history | spine usage TestAWrongClockAtTheStartTakesNothing |
| Own review | Secrets of the mail, backup and Pi-hole settings were not looked for in a log | spine cmd TestContainerLogOfEachKind |
| Range review | Over a day the older copies of an app counted twice: 40 GB with 6 GB of new copies ended at 46 and had "grown" | spine usage TestTheHistoryEndsWithWhatIsShownNow, TestContracts; control-panel usage "older copies that grew are counted once…", "an unknown container takes its own copies along, once" |
| Range review | The disk warning named the Media folder when its older versions filled the disk | the same; control-panel usage "older versions that fill the disk…" |
| Range review | PostgreSQL was not up yet at the hourly count: every app's database was missing for an hour, also in the history | spine usage TestDatabasesThatAnswerLaterAreCountedSoon, TestDatabasesThatNeverAnswerDoNotStopTheCounting |
| Range review | A collation warning before PostgreSQL's answer: no database was counted | spine usage TestDatabaseSizes |
| Range review | AMD: a program that only held the GPU open made its app, the card and the box a dash | spine usage TestGPUAMDHeldOpenWithoutUse, TestGPUIntelWithoutEnginesIsNotKnown |
| Range review | An app's install record was cut in half: its stored secret stood in its log | spine cmd TestContainerLogOfAnAppWithADamagedRecord, TestContainerLogOfAnUntaggedAppWithADamagedRecord |
| Live check | During an app's update its container is stopped for a moment: a restart then said "not running", not that the update holds it | control-panel container-restart "409 while the app's update…" |
