# Pi-hole's first start: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | A first start cut short (a power cut, the container made again) after the pinned image made its database but before the first run ended, offline or online: the next start found the database, ran nothing and left no marker, so nothing was blocked until Pi-hole's weekly run | pihole-first-gravity.spec.ts "a first start cut short…" (six cases) |
| Range review round 1 (own) | A first download that failed online left no marker for the hourly line | pihole-first-gravity.spec.ts "a first download that fails online…" |
| Range review round 1 (own) | A Pi-hole rebuilt by a System update before its first start ended started with the image's own script | pihole-first-gravity.spec.ts "a rebuilt Pi-hole gets the first-gravity script too…" |
| Range review round 1 (own) | A marker left by an old first start must never remove a database Pi-hole has run on since | pihole-first-gravity.spec.ts "a database Pi-hole has run on since is never removed…" |
| Own review of the round-1 fixes | A block list database already there when the first-run marker was written, or no database looked for at all, could be taken for the first download's | pihole-first-gravity.spec.ts "a database older than the first-run marker…" |
| Pi-hole restarts its web a moment after some changes: the next question was cut off, and the install or the settings page failed | pihole-ask-again.spec.ts "a read on a kept connection…", "the sign-in is asked again too", "Pi-hole that never comes back…" |
| A write that only adds was sent twice, or an HTTP error asked again | pihole-ask-again.spec.ts "an HTTP error answer is not asked again…" |
