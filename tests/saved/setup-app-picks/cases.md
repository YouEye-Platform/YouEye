# Apps picked during setup and the "Your apps" row: saved cases

Until review round 2 the row made the phone home's pages shorter, and the tiles that no longer fitted were drawn on the
next page. Most cases below came from that. Now the grid never changes for the row: the pages scroll down instead.

| Round | Counterexample | Test |
|---|---|---|
| Review round 1 | An app moved on an admin's phone home while the row showed: the tiles the row had pushed to the next page were saved there (24 + 2 apps became 20 + 6), and the grid moved under the finger | ui install-row.browser "an app moved while the row shows" |
| Review round 1 (found while fixing it) | An app the row had pushed to the next page, picked up: a trembling finger moved it there for good, and the browser took the touch for a scroll and ended the drag | ui install-row.browser "an app in the last row" |
| Review round 1 | Kavita failed, was installed again from its Market page and succeeded: the row still said "Couldn't install Kavita" and showed it twice (also while the second try waited or ran) | ui install-queue-row "a failed install tried again" |
| Review round 1 | One app done and the row gone, then another install started elsewhere: the first one's tile said "Ready" without a link until that install ended; a failed read of the addresses was not tried again | ui install-row.browser "an installed app's tile gets its address" |
| Review round 1 (found while fixing it) | An install that ended while the home was being edited: the new app was no tile until the page was loaded again | ui install-row.browser "an app installed while the home is edited" |
| Review round 1 | A snapshot without a run id was taken as one fixed run, though no release ever sent one | ui install-queue-row "the bridge route" (400) |
| Helper review | An app held at the screen's right side by a finger that hardly moved: the page turned, but the app went back to its own page | ui install-row.browser "held at the right side" |
| Helper review | × on an app, then Done before it had shrunk away: the row was back and the pages it had shortened were saved | ui install-row.browser "an app taken off and Done tapped at once" |
| Helper review | The server's clock set back between a failed install and its second try: the old failure stayed | ui install-queue-row "a failed install tried again" |
| Review round 2 | Esc while an app was held with the row in view: once it was let go the row was back, but the pages kept the rows of the home without it, and the last two could not be reached | ui install-row.browser "Esc while an app is held" (held still, and moved) |
| Review round 2 | The dashboard had no snapshot at the first answer; the next one already held an app that had ended: the row said "Open", the home had no tile for it | ui install-row.browser "the first answer had no installs" |
| Review round 2 | A small phone, an app held still on a page there only because of the row: the browser moved the scroll, and the app was saved alone on a new page | ui install-row.browser "a small phone with two full pages" |
| Helper review 2 | A small phone (568 or 667 px high), or a row with long failures: the lowest tiles were cut off and nothing scrolled to them | ui install-row.browser "every app can be scrolled to" |
| Helper review 2 | × on another app with the keyboard while one was held: the shortened pages were saved | ui install-row.browser "an app taken off with the keyboard while another is held" |
| Helper review 2 | × on an app and another one dragged before the first had shrunk away: the first came back | ui install-row.browser "an app taken off, and another picked up before it had gone" |
| Helper review 2 | The dashboard restarted while an app was being installed: the row went and was never asked for again | ui install-row.browser "the dashboard restarted during an install" |
| Helper review 2 | The row came while a finger pressed an app: the app was lifted away from the finger | ui install-row.browser "the row comes while an app is pressed" |
| Helper review 3 | The same press, let go: it opened the app that was under the finger by then | ui install-row.browser "the row comes while an app is pressed" (a hold, and a tap) |
| Helper review 3 | The first list of apps was dropped for a second read, and that one failed: no apps until the next try | ui install-row.browser "the first list of apps shows" |
| Helper review 3 | An app dropped and held again at once, still gliding to its place: the hold did nothing | ui install-row.browser "an app still gliding" |
| Helper review 3 | A phone held sideways (568x320): the pages were lower than one app | ui install-row.browser "568x320" |
| Range review round 1 | Kavita installed, removed, then Mealie installed: "1 of 2 ready" with a tile for Kavita | control-panel ui-install-queue "an app removed since its install" |
| Range review round 1 (found while fixing it) | An app removed while another one was being installed: its tile stayed until the lane next changed | control-panel ui-install-queue "a removal that worked sends the row again" |
| Picks and a restored backup | Apps picked, then a backup restored in setup, and the picks saved again from another tab meanwhile: they are gone before setup is done | control-panel setup-restore-route "a restore drops the apps picked for a new setup…" |
| Picks and a restored backup | A restore refused before it starts keeps the picks; a resumed one drops them | control-panel setup-restore-route "a resumed restore drops them too…" |
| Picks and a restored backup | The picks can't be removed: the restore stops before anything is imported, and can be resumed | control-panel setup-restore-route "picks that can't be removed stop the restore…" |
| Picks and a restored backup | A starter app the Market doesn't let use all of Media is found before a release | control-panel check-starter-apps "an app that mounts all of Media fails…" |
| Setup from a phone | From 640 px wide the progress scrolled away and Continue stood below the whole list; on a phone nothing said that Continue would come | control-panel setup-app-picks.browser "only the list scrolls; the progress and Continue stay in the window" (360x640, 390x844, 768x1024, 1280x800), setup-app-picker "still setting up…" |
| Setup from a phone | Opening "Show details" below the apps made the page itself scroll, and the progress went away | control-panel setup-app-picks.browser "only the list scrolls; the progress and Continue stay in the window" |
| Setup from a phone | A phone on its side: the two bars left room for one app | control-panel setup-app-picks.browser "a phone on its side, and a page zoomed in" |
| Only the list scrolls | Text at 200 % on a small phone: the bars left the list no room | control-panel setup-app-picks.browser "text at 200 %", setup-app-picker "the page is as high as the window only where…" |
| Only the list scrolls | Large text, an app ticked with the keyboard: the bottom bar grew, the page began to scroll as a whole and the next app was far off the screen | control-panel setup-app-picks.browser "390x844, text at 200 %", "turning the phone keeps the person at the same apps" |
| Only the list scrolls | A step failed while the person was at the end of a page that scrolls as a whole: the error and Try again were a list away | control-panel setup-app-picks.browser "a phone on its side, and a page zoomed in" |
| Only the list scrolls | The secure-connection panel below the page, opened: it pushed Continue out of the window | control-panel setup-app-picks.browser "the secure-connection panel below" |
| Only the list scrolls | On a real server the app list was a strip of one line above an empty page: the wizard's fade between steps also animated the layout, so the bars were measured half-grown and the page never settled | control-panel setup-app-picks.browser "coming from the step before, the layout settles at once", "a phone on its side, and a page zoomed in" |
