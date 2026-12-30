# App notifications: saved cases

Specs are in `control-panel/tests/` and `ui/tests/`. The one marked (database) runs the dashboard's own SQL on a
throwaway PostgreSQL 17, which `run` starts when its programs are on this machine; without them it is skipped, and
`run` says so.

| Round | Counterexample | Test |
|---|---|---|
| Review round 1 | An app whose people's lists YouEye reads (Nextcloud, PeerTube, RomM) was restored or installed again and counted its entries from 1 again: the new ones had the row ids of old ones still in the person's list, so they were marked seen and never stored | notify-people.spec.ts "an app put back or installed again counts its entries from 1 again…", app-notify-database.spec.ts (database) |
| Review round 1 | The look could not be saved after a delivery: the same entry sent again must still be stored once | notify-people.spec.ts "a delivery whose look could not be kept is sent again and stored once", app-notify-database.spec.ts (database) |
| Review round 1 | A person's key was refused for good while an app's new items were sorted: nobody got a message in that pass | notify-people.spec.ts "a person whose key the app refuses for good may not see the item…" |
| Range review | An app with an address and an owner's input in one file: its notifications could not be turned on, and turned off they stayed "pending" | managed-notify.spec.ts "a file with an address and a value the owner gave…" |
| Range review | Data that came back got a new network, and a file with an address kept the old one: the app's messages went nowhere | app-proxy-address.spec.ts "…kept files that use the network are written again" |
