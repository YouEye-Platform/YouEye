# The minutes after a start: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Release test | A box with 20 apps needs 43 to 56 s to start them. The household folders pass asked for Navidrome's start meanwhile, gave up after 30 s, and the app kept an unfinished start on record while it ran: every System update was refused from then on | unfinished-start.spec.ts "a start asked for while Incus still starts the box's apps waits for it…" |
| Release test | The same record, from a start or restart that failed or was cut off by a restart of the Control Panel, stayed until somebody restarted the app; an app with YouEye AI stayed without it | unfinished-start.spec.ts "a start that did not finish on record is completed once the app runs…", "the watchdog completes them…" |
| Release test (own) | Completing a record must not bring back an app its owner turned off, nor one that does not run | unfinished-start.spec.ts "a record is left alone when…" |
| Release test (own, on a box) | YouEye ID was still starting when the watchdog finished the start: the record was complete, but the app's web access was never opened again | unfinished-start.spec.ts "what follows a start fails…" |
| Report | The start pass gave each app's start 30 s while Incus still started the others, so a box with many apps left unfinished starts behind | household-folders.spec.ts "the start pass waits for the box…" |
| Report | A stop that did not finish on record was never finished by anybody | unfinished-start.spec.ts "a stop that did not finish on record…", "the watchdog settles a stop…" |
| Report (own) | A start or stop that a restart of the Control Panel cut off stayed "applying"; ending such records must leave one that still goes on alone | unfinished-start.spec.ts "an operation cut off…", "the watchdog ends what is still "applying"…" |
