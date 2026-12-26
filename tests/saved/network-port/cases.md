# The wired port in use: saved cases

A box whose owner chose no port uses the one with the cable. A fixed address belongs to one port.

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | The cable is only in the second port and a fixed address is set in Settings: the box looked for the first port, found no cable there and refused the change (link_down) | spine `anyport_static_test.go` TestFixedAddressStaysOnThePortInUse "one cable" |
| Range review round 1 | The same with a cable in the first port too: the fixed address went to the first port instead of the one in use | TestFixedAddressStaysOnThePortInUse "two cables" |
| Range review round 1 | That fixed address kept, then back to an automatic one: the box stays on its port | TestFixedAddressStaysOnThePortInUse (its second change) |
| Range review round 1 | That fixed address not kept: the box is as before and uses any port again | TestUndoneFixedAddressLeavesThePortOpen |
| Range review round 1 | A request that names a port keeps that port | TestFixedAddressOnANamedPort |
| Range review round 1 (while fixing it) | The network file names no single port, or one that is gone: the first wired port with a cable | TestFixedAddressWithoutANamedPort |
| Review of the Wi-Fi port follow-up | The cable moved to another port moments ago and a fixed address is set: it went to the port the network file still named, which has no cable, and was undone (link_down) | TestFixedAddressGoesToThePortWithTheCable |
| Review of that fix | The same from Wi-Fi: the wired ports are held down until the change runs and can't tell which has a cable (carrier unreadable), so the port the network file named was saved. Cable only in the other port; both; the named one's cable seen a moment later; no network file yet; its port gone | TestFixedAddressFromWiFiGoesToThePortWithTheCable |
| Review of that fix | From Wi-Fi without a cable, or not kept: undone, back on Wi-Fi, the port stays open | the same test, "no cable" and "not kept" |
| Review of that fix (while fixing it) | An automatic wired address without a cable: an app's own network (always linked) was taken for a wired port | the same test, "automatic address without a cable" |
