# First setup, one question at a time: saved cases

Setup's pages showed everything at once: a name to type, three addresses, a notice to tick, the check on a page of its
own. Each page now asks one thing. The tests run the shipped pages in a real browser.

| Counterexample | Test (control-panel) |
|---|---|
| The address page asked for a server name, a pick of three and a tick before one could go on | setup-address.browser "one address, another one, and it is yours" |
| An address was claimed before anything was pressed, or without the notice's version | setup-address.browser "one address, another one, and it is yours", names-setup-recovery "wizard order" |
| "Show another" asked the service again while names were left, or stopped at the last one | setup-address.browser "one address, another one, and it is yours" |
| The way to one's own domain, a home address or the sub-addresses was lost | setup-address.browser "one's own domain, a home address and the fields behind them" |
| A home address did not follow the server's suggested name | setup-address.browser "one's own domain, a home address and the fields behind them" |
| A name this server holds could not be given back, or new names were asked for beside it | setup-address.browser "a name this server holds" |
| No internet, or no new names for now: no way on | setup-address.browser "no internet, or no new names for now" |
| The notice did not load: an address could be asked for all the same | setup-address.browser "a notice that does not load" |
| Another address wiped the reason a notice did not load, and no way on was left | setup-address.browser "a notice that does not load" |
| "It's yours." stayed after leaving the page, so the name could not be given back | setup-address.browser "a name just claimed is held after Back" |
| The keyboard's place was lost when the pressed button went away | setup-address.browser "by keyboard" |
| "Weiß" or "Sørensen" lost a letter in the home address | setup-address.browser "a home address keeps every letter of the name" |
| A dash for a last name made "The -s"; "ИВАНОВ" made "ИВАНОВых" | setup-starter-title.spec |
| The check's frame does not load: no way on, or a wrong code accepted | setup-address.browser "the check does not load here" |
| A check left open too long could only be started over from the page before | setup-address.browser "a check left too long" |
| The reason of a refused name stayed beside another one | setup-address.browser "a refused name" |
| A server was called "YouEye" or a random name although its owner has a last name | setup-starter-title.spec |
| The owner's last name was told to somebody else than the owner during setup | setup-owner-name-route.spec |
| Opening the icon page, or saving without a pick, changed the icon | setup-icon.browser "the other places", "setup at 390 px" |
| Picking an icon moved or replaced the others | setup-icon.browser "setup at 390 px" |
| "Show others" lost the picked icon, or brought ones that were just there | setup-icon.browser "setup at 390 px" |
| A photo that took long to read undid the shape picked meanwhile | setup-icon.browser "setup at 390 px" |
| The review no longer told how far the address's certificate is | setup-icon.browser "setup at 390 px" |
| In Settings on a phone the icon page opened with its heading under the top bar | setup-icon.browser "the other places" |
| Closing the icon's own sheet with Escape closed the widget's settings around it, or kept what was tried | setup-icon.browser "the other places" |
| Undo on the title brought back the old icon | setup-icon.browser "the other places" |
| A picture was saved at each tap, or a photo before Continue | your-picture.browser "someone without a picture", "a photo waits for Continue" |
| Someone's own photo was replaced because it could not be read, or by going on without a pick | your-picture.browser "a picture that can't be read", "the picture someone has"; picture-choices.spec "a picture counts as none" |
| "Show others" or another pick put one's own picture out of reach | your-picture.browser "the picture someone has", picture-choices.spec "twelve different pictures" |
| A save that failed went on, or lost the pick | your-picture.browser "a save that fails" |
| Settings changed the picture on Cancel, or picked one for somebody without | your-picture.browser "Settings" |
| Pictures had English names in every language | picture-choices.spec "every picture and category" |
| On a real server the title's preview stayed empty: the Control Panel's compiled pages kept the drawing made before the font was there | setup-icon.browser "setup at 390 px", "setup at 1280 px" (the pages are compiled there as in a build) |
| Setup refused because the server was busy: a sentence about "retained lifecycle state", in English only | setup-progress.spec "a server busy with something else" |
| Once a name was held, the sub-addresses and the YouEye ID name could be reached only by giving the name back | setup-address.browser "a held name keeps the fields behind an address" |
| A last name in capitals: "The LYNCHes" | setup-starter-title.spec "the owner's last name makes the suggested server name" |
| Escape in "Choose the icon yourself" closed the dialog around it (the greeting's settings on the home) instead of the sheet | setup-icon.browser "the other places" |
| "Use server title" while one's own icon page was open: the old icon stayed among the eight, and picked | setup-icon.browser "the server's title taken on the icon page …" |
| An uploaded photo was gone after another icon and "Show others" | the same test |
| An app's saved title came back with its keys in another order: the first pick moved the icons and lost the one the app had | setup-icon.browser "a saved title comes back with its keys in another order" |
