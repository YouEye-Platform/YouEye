# AI agents reading the timeline: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | An agent read entries, then made 20 other calls: the read was gone from Lately in the person's Settings, with no way to older lines | control-panel identity-agent-timeline.test.ts (130 lines read a page at a time, each once; nobody else's); agent-lately.browser.mjs "a timeline read under many other calls…" |
| Range review round 1 | With thousands of entries apps added, a list read of one entry opened every one of them, ran past youeye-api's 10 seconds and used up a one-time permission each time | ui timeline-index-database.spec.ts "after the PIN for an agent…"; api tools_test.go TestTimelineEntriesMayTakeLonger |
| Range review round 1 | Every filter, order and page must answer what opening every entry does (own times out of order, damaged entries, odd values from apps) | ui timeline-index-database.spec.ts "every filter, order and page…" |
| Range review round 1 (own) | The index must not open with an old PIN, nor keep deleted entries | ui timeline-index-database.spec.ts "the index says nothing without the PIN's key…" |
| Range review round 1 | An admin ticked Manage the box and mistyped the timeline PIN: the page came back without the tick, and the agent was connected without it | control-panel agent-consent-timeline.spec.ts "after a wrong PIN an admin keeps…" |
