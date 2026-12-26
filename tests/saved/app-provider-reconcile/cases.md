# App provider reconciliation

- A capabilities request and the LiteLLM and Ollama provider writes all return the same platform error code. Each app gets one warning with its own name and first request ID. The whole-pass warning has its own entry, and retries with new request IDs stay quiet. See `each app refusal is logged once with the app and its first request` in `control-panel/tests/app-providers.spec.ts`.

## Models after an app was off

The Control Panel sends the app's record at its start; YouEye AI reads the models. These cases are held by YouEye AI's own repository, `apps/server/src/services/app-providers.postgres.test.ts` (its real engine, run by `bun scripts/test-engine-postgres.ts` there; `run` here does not start them).

- Ollama was turned off and on, and answered some seconds after its start: its models stayed away from every app until somebody pressed Refresh models. See `the models are back after a stop and a start of an app that answers late`.
- The app did not answer while the engine read its new list: the refresh counted as done, and the new model never arrived. See `a new model still arrives when the app was down as the engine read its list`.
- After a restart of the whole box the Models page was opened while Ollama still started: the empty list was kept. See `a catalog sync while the app is down on a fresh engine does not lose its models for good`.
- An app that is slow to start waited for the 5-minute round. See `a started app is read until it answers, once per app, and never after the jobs stop`.
- An engine that offers nothing of an app must not be woken every 5 minutes. See `an engine that read the app's list and offers none of it is asked once, not at every read`.
- A group with only an app's model said "Some routes need a provider connection." See `a group counts what its owner's active connections serve, with or without a saved key` in `managed-platform.postgres.test.ts`.
