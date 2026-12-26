# Setting up from a phone, from the robot check to the title step: saved cases

After the robot check the page waited for one answer without a limit, and nothing asked the server how the claim went. A
refresh began setup again at "new or restore", though the name was already claimed.

| Counterexample | Test (control-panel) |
|---|---|
| The claim went through, its answer never came: the page waited forever | setup-names-claim.browser "the start's answer never comes", names-claim "a start whose answer never comes" |
| The phone was locked during the claim: the page stayed as it was when it came back | setup-names-claim.browser "a page asleep during the claim", names-claim "a page asleep for 5 minutes" |
| The Names service took over a minute: a refresh, or another browser, showed setup's first screens | setup-names-claim.browser "a claim that takes long" |
| The check never reached the server: nothing said so | setup-names-claim.browser "a check that did not reach the server", names-claim "nothing under way and nothing held" |
| The check never arrived, and an earlier try's failure was shown as this one's | names-claim "an earlier try's failure is not taken for this claim's" |
| The reason of an earlier try was still shown after its name was released | names-setup-recovery "choosing a different name during setup" |
| The setup run's status answered an error: taken for "no run", setup began at the start | setup-names-claim.browser "a request of the page's start that is never answered" |
| The setup run could not be asked for: the browser's own English error | setup-names-claim.browser "a setup run that cannot be asked for" |
| Releasing the name had no limit, and a second try after a lost answer was refused | setup-names-claim.browser "a released name whose answer never came is gone" |
| The account was made but the answer never came: the page asked for a new account | appliance-first-browser-claim "an account that was made without its answer" |
| A claim that failed after the page was refreshed: its reason was lost | setup-names-claim.browser "a failed claim" |
| The server went away during the claim | setup-names-claim.browser "a server that does not answer during the claim" |
| A late answer after the status had decided: the page moved on twice | names-claim "a start answered after the status decided moves on once" |
| One of the page's first requests was never answered: an endless spinner, also after a refresh | setup-names-claim.browser "a request of the page's start that is never answered" |
| A refresh during a setup run, after a failed one, or with an address of one's own must go on as before | setup-names-claim.browser "a setup run, going on or failed" |
| A home DNS server dropped the first question for the Names service: "Securing your address" failed with a code | names-provision "a Names service that answers the third question is enough", "…never answers is told in plain words" |
| The same for a saved name staged before setup (`youeye names import`): it asked only once | names-provision "a saved name staged before setup asks for the service as patiently" |
| While names were only being looked up the page said "Verification is in progress" | setup-names-claim.browser "while free names load" |
| Any device on the network was told the admin's user name | appliance-claim-route "a claimed box whose setup is unfinished says that it has an admin, never who" |
