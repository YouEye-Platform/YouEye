# Wi-Fi networks that show by themselves, and the installer's short path: saved cases

The installer asked for software, SSH keys and console access on every machine, and the list of Wi-Fi networks changed
only when someone pressed a key. A Dev ISO on Stable was refused after the drive had been chosen for erasing.

| Case | Test |
|---|---|
| A row moves under the finger when the list is refreshed, or the chosen network leaves it | appliance/ordering/wifi `TestMergeKeepsRowsInTheirPlace` and control-panel host-network-change "the Wi-Fi list follows the rule of the installers" (one file of cases: `testdata/merge.json`) |
| The list changes under the choice, and the choice moves to another network | installer `TestTheListIsRefreshedUnderTheCursor`, installer-navigation "the networks refresh by themselves", control-panel wifi-networks.browser "networks show by themselves" |
| A scan runs, or something typed is lost, while a password is typed | installer `TestNoLookDuringAnAction`, installer-navigation "no look while a password is typed", wifi-networks.browser "nothing is looked for or lost" |
| A look that began before the network was chosen drops it, or shows it as strong; a failed look says nothing | installer `TestAFailedLookKeepsTheChosenNetwork`, installer-navigation "the networks refresh by themselves" |
| After a Wi-Fi could not be left, the page never looks again | installer-navigation "the networks refresh again after a Wi-Fi could not be left" |
| "Choose another Wi-Fi" after a hidden network was joined keeps its name in the form, and the list stays paused | `installer-page.browser.mjs` "after a joined hidden network" |
| Back while Save leaves the Wi-Fi: the dropped change is saved, and the next page is thrown away | installer-navigation "Back waits while Save leaves the Wi-Fi" |
| The page is closed and opened again, and every scan fails while the kernel ends the first one | appliance/ordering/wifi `TestAnEndedScanIsStoppedInTheKernel`, `TestAScanWaitsForABusyRadio` |
| The focus or something typed is lost when networks, a refusal or a cable arrive on the installer's page | `installer-page.browser.mjs` |
| A join waits for a running scan | installer `TestAJoinAndAnInstallationEndTheLook`, spine `TestWiFiScansRunOneAtATimeAndNeverDuringAChange` |
| Settings scans while a network change is unfinished, or for hours on an open page | spine `TestWiFiScansRunOneAtATimeAndNeverDuringAChange`, control-panel "it stops after five minutes and a click starts it again" |
| Back on a page of the advanced options keeps the change | installer `TestAdvancedOptionsKeepOrDropAChange`, installer-navigation "each page of the advanced options" |
| The shorter path writes another answer than before | installer `TestServeAndTextWizardWriteIdenticalAnswers` |
| An ISO newer than its channel is refused only at the erase page or at the first start | installer `TestReleaseLookupOffersTheChannelThatTakesThisInstaller`, `TestTheReviewOffersTheOtherChannel`, installer-navigation "a refused release turns Install off" |
| A slow or missing answer about the channel holds Install up | installer `TestARefusalDoesNotWaitForTheOffer`, installer-navigation "without an answer Install goes on" |
| "Choose another Wi-Fi" while the next look takes seconds: nothing was chosen, and Enter asked for a hidden name although networks stood in the list | `installer-page.browser.mjs` "after a joined network the first one is chosen at once" |
| A joined hidden network left by "Continue without Wi-Fi", or for a cable in Advanced options, kept its name in the form, and the list stayed paused | `installer-page.browser.mjs` "a joined hidden network left by going on without Wi-Fi", "a joined hidden network left for a cable" |
