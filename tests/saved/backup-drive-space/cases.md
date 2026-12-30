# What a backup drive keeps: saved cases

| Round | Counterexample | Test |
|---|---|---|
| First plan | 61 nightly automatic backups with changing sets of apps: every one stayed on the drive for ever | spine `retention_restic_test.go` TestOldAutomaticBackupsLeaveARealRepository (a real restic) |
| First plan | An app backed up weekly fell to one backup when only the newest set of a week stayed | `retention_test.go` TestKeptPointsNightAfterNight, TestKeptPointsRules |
| First plan | A drive that is already full: the old backups leave before the new one is written; one that can't be removed does not stop the backup | TestOldPointsGoBeforeTheSetIsWritten and the tests beside it |
| First plan | A repository that fails its check loses nothing; manual and pre-restore points, and points whose contents are not known, stay | the same |
| First plan | A backup that found no room left half a set on the drive, and said only what restic said | TestAFullDriveSaysSoAndGetsItsRoomBack (a real restic on a small drive) |
| While building | A list an older version wrote, whose Homes the drive failed to read: a point that holds a Home could go | TestAPointWhoseHomesAreNotKnownStays |
| First plan | Old backups that could not be removed: Settings says why, and the backup is not made again half an hour later | control-panel backup-scheduler-left-out.spec.ts, backup-set-running-update.spec.ts |
| Review | The box stopped while the room of many old backups was given back: the list offered backups that were gone | TestTheListIsRightWhileRoomIsGivenBack |
| Review | A clean-up that was cut off or failed was never finished once nothing was old, and the drive stayed full | TestARemovalThatFailsStillStoresTheSet |
| Review | The box's own temporary folder was full, and the owner was told to buy a larger drive | TestABackupWithoutRoomIsCleanedUp |
| Review round 1 | The drive was 10 to 45 MB too small for the set: restic waited for itself for ever, and the backup for 6 hours | TestADriveALittleTooSmallNeverHangs (a real restic), TestASetThatDoesNotFitIsNotBegun |
| Review round 1 | A backup that was cut off left its part of the set on the drive while nothing was old | TestAStoppedBackupIsCleanedUpByTheNext |
| Review round 1 | The drive's points could not be listed, and Settings said only "exit status 1" | TestNothingIsRemovedFromADamagedRepository "snapshots" |
| Leftovers of 0.13 | An app in the automatic backups was removed: every later run failed, for the server and the other apps too | control-panel backup-scheduler-left-out.spec.ts, agent-consent.spec.ts (a backup an agent starts) |
| Leftovers of 0.13 | A set that did not fit was written to the box again every 30 minutes | backup-scheduler-left-out.spec.ts "a drive that is too full" |
| Leftovers of 0.13 | A last run, or a failure, saved while the clock was years ahead stopped the automatic backups | backup-scheduler-left-out.spec.ts "years ahead", "whatever the clock said" |
| Leftovers of 0.13 | A point read while old ones were being removed failed at once | spine TestAReadWaitsForARemoval (a real restic) |
