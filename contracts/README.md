# Contracts between components

Fixtures that two components read with their own code, so a change on one side fails the other side's tests.
Each fixture is written by the producer's test and parsed by the consumer's test.

| Fixture | Producer (writes it) | Consumer (parses it) |
|---|---|---|
| `spine-cp/status-appliance.json` | Spine `GET /api/status` types (`spine/internal/api/backup_contract_test.go`) | CP backup identity (`control-panel/tests/spine-contract.spec.ts`) |
| `spine-cp/backup-store-request.json` | CP `backupStoreRequest` (`control-panel/tests/spine-contract.spec.ts`) | Spine strict decoder (`spine/internal/backup/contract_test.go`) |
| `spine-cp/disk-health.json` | Spine `GET /api/appliance/disk` report (`spine/internal/diskhealth/diskhealth_test.go`) | CP disk health issues and card (`control-panel/tests/disk-health.spec.ts`) |
| `spine-cp/host-space.json` | Spine `GET /api/appliance/space` report (`spine/internal/hostspace/hostspace_test.go`) | CP State and Data space issues (`control-panel/tests/host-space.spec.ts`) |
| `spine-cp/usage.json`, `spine-cp/usage-history.json` | Spine `GET /api/appliance/usage` report, live and with `range=day` (`spine/internal/usage/contract_test.go`) | CP usage per app (`control-panel/tests/usage.spec.ts`) |

After an intended change, regenerate with `YOUEYE_UPDATE_CONTRACTS=1` on the producer's test, then run the
consumer's test. Both sides must pass before the change ships.
