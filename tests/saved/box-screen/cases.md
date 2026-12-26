# The box's own screen: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | One failed network check (a change that was undone, the release source away for a moment) on a box that is set up: the screen said "The network needs attention" for good, though the network worked | installer `box_screen_network_test.go` TestBoxScreenAfterAFailedNetworkCheck |
| Range review round 1 | The same on Wi-Fi | TestBoxScreenAfterAFailedWiFiCheck |
| Range review round 1 | Without an address the page says so, with N; the address comes back and the everyday page is there | TestBoxScreenAfterAFailedNetworkCheck |
| Range review round 1 | A first start that is not done keeps its own words | TestBoxScreenFirstStartKeepsItsWords |
| Range review round 1 (small note) | What the network check found was cut off in the middle of a word | TestBoxScreenAfterAFailedNetworkCheck |
| Setup from a phone | The first account existed, setup did not: the QR code and the address were gone from the screen, and the phone that had closed the page could not find its way back | TestBoxScreenUntilSetupIsFinished, TestBoxPages "claimed, setup not finished", TestConsoleShowsSetupAddressesAndQR |
| Setup from a phone | Setup left open for an hour: the screen said "The dashboard does not answer", or turned itself off | TestBoxScreenSaysThatTheDashboardIsDown, TestConsoleScreenTurnsOffOnlyWhenReadyAfterTheSetMinutes |
| Setup from a phone | Settings that are missing, damaged or from an older release count as set up; so does any value but a plain `false` | TestBoxScreenUntilSetupIsFinished |
| Setup from a phone | N stays protected once the first account exists, though setup is not finished | TestApplianceConsoleNetworkSetupBeforeAndAfterClaim |
| Setup from a phone | After one failed network check every start ended the eye early and said "The network needs attention" until the address came, about 4 seconds later | TestBoxScreenKeepsTheEyeAfterAnOldFailedNetworkCheck |
| Setup from a phone | A finished box went back into setup while its screen was off: the code to scan stayed dark until someone pressed a key | TestConsoleScreenSKeyAndWaking |
| The network page | N to a Wi-Fi: the list fills by itself, the mark stays on its network, the check, Keep, the program behind it ends | TestBoxNetworkJoinsAndKeeps, TestBoxNetworkMark, Spine TestNetworkScreenJoinsAndKeeps |
| The network page | Enter pressed once too often on Keep or Undo: Undo is marked first | TestBoxNetworkCableAndUndo |
| The network page | A wrong Wi-Fi password: the reason, with the name and password still there | TestBoxNetworkHiddenAndWrongPassword |
| The network page | Esc on every page; while a change runs or waits it decides nothing | TestBoxNetworkEscape, Spine TestNetworkScreenInputCloses |
| The network page | The screen's program starts again while a change waits for Keep: N shows it, and Keep lets the first setup go on | TestBoxNetworkOpensOnAWaitingChange, Spine TestNetworkScreenInputCloses |
| The network page | Five minutes without a key close it and forget what was typed, but not during a change | TestBoxNetworkClosesByItself |
| The network page | Root password: nothing starts without it; wrong, empty, right; asked again the next time | TestBoxNetworkRootPassword, TestNetworkProgram |
| The network page | The box is claimed while the page is open without a password, also while a change waits for Keep | TestBoxNetworkClosesWithTheClaim |
| The network page | An installed YouEye without the command (it prints its help), one that says nothing, another schema: the text prompts | TestBoxNetworkFallsBackToTheTerminal |
| The network page | No password in any answer, error or journal line | Spine TestNetworkScreenRefusals, TestNetworkConsoleChange, TestNetworkProgram |
| The network page | An arrow key whose bytes arrive in two parts, a pasted password, Esc alone | TestBoxScreenReadsKeys, TestBoxScreenReadsEscape |
| The network page | Esc right after the first start let go of the network: the change had begun, and the screen said nothing | Spine TestNetworkScreenWaitsForTheFirstSetup |
| The network page | Keep that could not be saved left a page that could do nothing | TestBoxNetworkKeepFails |
| The network page | On Wi-Fi already: a look at every channel outlasts its limit, and the list stayed empty | `appliance/ordering/wifi` TestAScanCutOffByTheLimitKeepsWhatItFound |
| A laptop's lid | Shut: the screen goes dark whatever it shows (the eye, setup, something that needs attention, "never", the network page, another console), and no key, message or program turns it on | TestBoxScreenLidShut, TestConsoleScreenLidShut |
| A laptop's lid | Opened: the screen is on, and the minutes until it turns off start anew | TestBoxScreenLidShut, TestConsoleScreenLidShut |
| A laptop's lid | A key that something presses inside the shut laptop opened the network page or answered it | TestBoxScreenLidKeys |
| A laptop's lid | Shut with an outside monitor: a box like any other; the monitor plugged in or pulled later counts at once | TestBoxScreenLidWithAMonitor, TestLaptopLidMonitors |
| A laptop's lid, review | A monitor that reads as unplugged while it sleeps: no key woke it, or it came on by itself again and again | TestBoxScreenLidWithAMonitor |
| A laptop's lid, review | Graphics without a driver: nothing says what is plugged in, and the only picture went dark | TestLaptopLidMonitors |
| A laptop's lid | A box without a lid, a lid that can't be read, a lid whose driver loads late | TestLaptopLidSwitch |
| A laptop's lid | A restart while it is shut leaves the screen dark, before the first picture too | TestBoxScreenLidThroughARestart |
