# The box's own screen: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | One failed network check (a change that was undone, the release source away for a moment) on a box that is set up: the screen said "The network needs attention" for good, though the network worked | installer `box_screen_network_test.go` TestBoxScreenAfterAFailedNetworkCheck |
| Range review round 1 | The same on Wi-Fi | TestBoxScreenAfterAFailedWiFiCheck |
| Range review round 1 | Without an address the page says so, with N; the address comes back and the everyday page is there | TestBoxScreenAfterAFailedNetworkCheck |
| Range review round 1 | A first start that is not done keeps its own words | TestBoxScreenFirstStartKeepsItsWords |
| Range review round 1 (small note) | What the network check found was cut off in the middle of a word | TestBoxScreenAfterAFailedNetworkCheck |
