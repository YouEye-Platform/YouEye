# The offline install: counterexamples and the tests that hold them

The boot network check (`spine/internal/boot/scripts/network.sh`) is also the check behind every network change in
Settings. With an offline installer's files it accepts "no internet" (a link and an address, asked twice) in first
deployment and at boot always; in a network change (`YOUEYE_NETWORK_RUN=change`, set by the change's Go code) only
when one fetch of the release source on the setting in use, before the change applies the new one, does not reach it.
`run` runs them all; each case is in `spine/internal/boot/scripts/network_test.sh` unless it names a Go test.

| round | the counterexample | the test that holds it |
| --- | --- | --- |
| 0.11 range review | Offline files on the box, the last check reached the internet, a change to a fixed address whose DNS server does not answer: it was kept ("No internet; YouEye sets itself up from the installer's files") and the box lost the internet. It must fail with `dns_unavailable` and be undone. | `offline_change_undone 'after a failed change'`, `offline_change_undone 'source lost after the change'` (the source answers before the change) |
| 0.11 range review 2 | Installed offline (last status `ready`, `internet: false`, no record of internet), the internet came later with nothing checking it, then a change to a fixed address whose DNS server does not answer: a record of past internet missed it and kept the change. The source answers on the setting in use just before the change, so it must fail with `dns_unavailable` and be undone (one fetch before the change). | `offline_change_undone 'status offline, internet now'` |
| 0.11 range review 2 | First deployment whose earlier attempt reached the release source (status `ready`, a `had-internet` record) and lost the internet on the retry stopped at `needs_attention` though the box holds every file it needs. First deployment must go on from the files (`ready`, `internet: false`). | "First deployment whose earlier attempt reached the internet" |
| 0.11 range review 2 | The network change must tell the step it is a change, keeping the rest of the environment. | Go `TestNetworkChangeStepRunsAsChange` (`spine/internal/cmd/network_change_test.go`) |
| 0.11 range review 2 | An offline box (the source answers neither before nor after), even one whose last status was online, still changes its address (`ready`, `internet: false`); a Wi-Fi change asks before it joins, over the routes in use, and needs the internet on Wi-Fi when the box had it. | "An offline box (the source answers neither", "A Wi-Fi change with the offline files" |
| existing | A first start with the offline files and no status yet sets itself up with no internet (`ready`, `internet: false`). | "A first start: no status yet." |
| existing | A box only ever offline (last status `internet: false`) stays accepted with no internet. | "Only ever offline: the last status says internet:false." |
| existing | A box only ever offline whose check failed (the previous setting's check after a failed change) is still accepted. | "A box only ever offline whose check failed" |
| existing | One attempt is never enough with the offline files; no link is never enough; without the files no internet fails, in first deployment and in a network change. | `offline files made a single attempt ready`, `offline files passed with the link down`, `no internet passed without offline files`, `no internet passed a network change without offline files` |
