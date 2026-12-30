# System updates always finish: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Report | An app with a process that ignores its stop: the checkpoint ended at `incus stop`, so no update could ever be installed | core_checkpoint_stuck_test.go, core_checkpoint_busy_test.go "TestCoreCheckpointGoesOnPastAnAppIncusIsStillStopping" |
| Report | The checkpoint's own stop still ran in Incus, so all three tries of the undo's fence failed at the hold and the box stayed closed | core_checkpoint_busy_test.go "TestCoreRecoveryFenceGetsPastAContainerIncusIsStillStopping" |
| Report | Two apps connected while both ran, neither restarted since: YouEye's own DHCP client kept the app running through its stop | core_checkpoint_busy_test.go "TestCoreWriterStopEndsConnectionDhcpClientsFirst", "TestCoreRestartEndsConnectionDhcpClientsFirst"; spine-dhcp-stop-script.spec.ts |
| Report | A fence that gave up was never run again: only hand work on the console opened the box | core_recovery_fence_again_test.go "TestCoreRecoverRunsAFenceAgainThatDidNotFinish", "TestCoreWatchdogGoesOnWithTheFenceOfAnUpdateThatChangedNothing" |
| Report (own) | The fence's child was killed, or the power went before it was launched, so it left no result to judge | core_recovery_fence_again_test.go "TestCoreRecoverRunsAFenceWhoseAdmissionWasLost", "TestCoreRecoverRunsAFenceAgainThatDidNotFinish" |
| Report (own) | A fence that still runs must never get a second one beside it | core_recovery_fence_again_test.go "TestCoreRecoverLeavesARunningFenceAlone" |
| Report | An app's start ended with an error on record: every update was refused, without the app's name | core_checkpoint_inventory_test.go, core_checkpoint_power_test.go; core_update_test.go; core-update-panel.spec.ts "an update refused because an app's last start has not finished…" |
| Report (own) | A stop cut off by a restart of the Control Panel stayed "applying" on record for good | unfinished-start.spec.ts "an operation cut off…", "the watchdog settles a stop…" |
| Report | YouEye ID was being replaced when the network pass ran: healthy apps were stopped with a critical issue and stayed off | app-network-noop.spec.ts "a YouEye part that is replaced…", "a part being created, started or stopped is not ready…" |
| Report (own) | Keeping apps on must not keep one on whose own isolation fails in the same pass | app-network-noop.spec.ts "an app whose own isolation fails…" |
| Report (own) | A YouEye part that never comes back must not go unnoticed | app-network-noop.spec.ts "a part missing for more than 5 minutes…" |
| Report | In the minute after an update an app open to everyone sent its visitors, and programs that use its API, to the sign-in | access-withdrawn.spec.ts "the minute after an update…", forward-auth-cache.spec.ts "a public app that is not in force yet…" |
| Report (own) | A failed look at the session counted as "no session" | identity-token-lookup.spec.ts, forward-auth-cache.spec.ts "a session that could not be looked up…" |
| Review (own) | The power went between the fence's step and the executor's first receipt, or its admission was refused: no later recover ever launched it | core_recovery_fence_again_test.go "TestCoreRecoverStartsAFenceThatNeverGotToItsLaunch" |
| Live check | A fence refused by an app's record said "changed" for one it could not accept, so nobody could see which app | core_recovery_fence_again_test.go "TestCoreRecoveryFenceSaysWhichAppRecordItRefuses" |
| Review (own) | A hold Incus refused while the container was between states came back as another error, one the fence does not try again | core_checkpoint_busy_test.go "TestCoreHoldKeepsTheRefusalOfAContainerBetweenStates" |
| Review (own) | The watchdog's three tries to finish a stop were used up while a System update still held the app | unfinished-start.spec.ts "the watchdog settles a stop…" |
| Review (own) | An app its owner turned off said "YouEye is starting" and loaded again without end | access-withdrawn.spec.ts "an app that is turned off says so…" |
| Review (own) | The proxy missing or being stopped still counted against every app | app-network-noop.spec.ts "the proxy missing, or refusing a change…" |
| Gate | The power went just as Incus began to unpack the new version's image: the box went back by itself, but every later try of that version failed ("Storage volume record already exists") | imagevolume_test.go "TestRepairImageVolumeDeletesOnlyAHalfMadeVolume", "TestCreateRepairsAHalfMadeImageVolumeAndTriesAgain" |
