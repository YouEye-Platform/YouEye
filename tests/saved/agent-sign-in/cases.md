# Agent sign-in: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | A Control Panel start inside an update (before youeye-api is made) wrote the /mcp route from youeye-api's static address alone; rolled back, the older version kept it (502) | caddy-managed-reconciliation.spec.ts "a start before youeye-api and youeye-drive are made…" |
| Range review round 1 | Nothing put /mcp in once Spine made youeye-api after the update committed, until the next Control Panel start | caddy-managed-reconciliation.spec.ts "once youeye-api and youeye-drive are made, /mcp and /dav are routed…", "the health monitor's pass puts the core containers' routes back…" |
| Range review round 1 | A stopped youeye-api-previous (a replacement of youeye-api cut short, or its give-back failed) refused the next System update: "foreign or ambiguous container prevents writer closure" at the checkpoint, "native writer inventory changed" at its writer check | spine systemupdate TestCoreCheckpointLeavesAStoppedAgentServerPreviousAlone (with no new youeye-api, a running one and a stopped one beside it) |
| Alpha gate | After the update, `youeye app list`, `youeye container list` and `youeye status` called youeye-api an untracked container ("2 app(s) running but not tracked by Control Panel" on every box) | spine `control_helpers_test.go` TestTrackedContainerNamesHoldTheAgentServerAndDrive |
| Alpha gate fix review | Counted as the box's own, youeye-api was no longer shown by any routine CLI view | spine `control_helpers_test.go` TestSystemContainersShowTheAgentServerAndDriveFromIncus (`youeye container list` rows, CATEGORY system; `youeye status` System Containers) |
