# Installing, updating and removing apps: saved cases

What an app's removal and failed install leave behind, and what the next install of the app gets. Specs are in
`control-panel/tests/`. The ones marked (database) run YouEye ID's own SQL on a throwaway PostgreSQL 17, which `run`
starts when its programs are on this machine; without them those tests are skipped, and `run` says so.

| Round | Counterexample | Test |
|---|---|---|
| Plan | An app installed as "Only me", opened to everyone, removed with its data and installed again was open to everyone; the same for chosen people, groups and public access | admission-store.test.ts "opened to …, removed with its data: the default again" (database) |
| Plan | An app removed with its data could be installed again only by whoever had installed it first | admission-store.test.ts "another administrator installs it and owns it" (database) |
| Plan | A removal failed at its DNS step and was finished by the network pass or `--force`: the app could never be installed again ("Application ownership is quarantined"), and the DNS record or the sign-in client stayed | removal-finished-later.spec.ts, admission-store.test.ts "a removal finished later…" (database) |
| Plan | A first install failed: its access record stayed with that person as the owner, and the next installer got both | removal-finished-later.spec.ts "a failed install closes the record it opened…", install-failures.spec.ts |
| Plan | An app removed keeping its data must come back as it was, for its owner only | admission-store.test.ts "removed keeping its data…" (database) |
| Plan | A backup made before the removal must still restore once somebody else installed the app | admission-backup.test.ts "a backup from before the app was removed and installed by somebody else…" |
| Plan | Two DNS changes at the same moment: the second dropped the first one's record; signed-in seats of the network shield were used up by many removals | pihole-ask-again.spec.ts |
| Own | Two administrators install the removed app at the same moment: one record, one owner | admission-store.test.ts "two administrators…" (database) |
| Own | Only the volumes are left, and nothing names them: closing the record then would stop `--force --delete-data` | removal-finished-later.spec.ts "kept data that can be taken back…" |
| Review | An update had dropped a container before the app was removed with its data and installed again: every older backup was refused for good | admission-backup.test.ts "a backup that names a part the app dropped…" |
| Review | An install over kept data by somebody else, or without the choice to use it, showed only the general failure sentence | market-installed-safety.spec.ts, install-tracker-durable.spec.ts |
| Review | A restore's removal failed at its DNS step and the pass finished it: the app's access record was closed as deleted, and the same restore was refused until the app had been installed fresh | removal-finished-later.spec.ts "a restore's removal that failed at one step…", market-installed-safety.spec.ts "a restore's removal says so in the install record…" |
| Review | A restore's install was cut by a Control Panel restart before its install record: its clean-up closed the access record, with the same refusal | removal-finished-later.spec.ts "a restore's install that a restart cut…", install-tracker-durable.spec.ts "a restore's install says so in its record…" |
| Own | A restore's install was cut after its install record: nothing cleaned it up, and the app could be neither removed nor restored again | install-tracker-durable.spec.ts "a restore's install that a restart cut after its install record…", removal-finished-later.spec.ts, the same name |
| Review | After each of them, a fresh install of the app must still not be refused | removal-finished-later.spec.ts `installsFresh` in both |
| Review | After a restore's removal failed, the owner removes the app with its data: its record is closed as ever | removal-finished-later.spec.ts "the owner removes the app after a restore's removal failed…" |
| Own | An install failed because another app was removed in the same second: its bridge was still in Incus's list, or its lease was already gone | app-network-noop.spec.ts "another app's bridge that goes away…", "a look between a removal's two steps…" |
| Own | The clean-up of a cut install failed once (the network shield was off) and was never tried again: a pass that found nothing due kept every later one from starting, until the Control Panel restarted | install-tracker-durable.spec.ts "a cleanup that failed is tried again after 1, 5 and 15 minutes…", "passes that find no interrupted install…" |
