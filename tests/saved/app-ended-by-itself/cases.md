# An app that ends by itself after a connection was made while it ran: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Report | Zigbee2MQTT was connected while it ran and then ended by itself. The DHCP client YouEye had started for the connection kept its container Running, so the app stayed off until somebody restarted it | app-prober.spec.ts "an app that ended by itself while it was still starting…" |
| Report | Its check only said "starting" for the app's whole start time | the same test (30 s after its start) |
| Own | What is left must be ours alone: the app's process, one that can't be read, or a DHCP client of the app's own means it still runs; the look's own shell and a process that already ended don't count | app-network-caddy-nic.spec.ts "an app ended by itself only when…" |
| Own | A healthy app gets no exec; an operation that takes the app during the look has it to itself | app-prober.spec.ts "an app that answers is never looked into…", "an operation that takes the app during the look…" |
| Own | An app that is never asked anything never failed a check, so it was never looked into | app-prober.spec.ts "an app that nothing is asked of…" |
