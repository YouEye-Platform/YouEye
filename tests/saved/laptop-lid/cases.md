# A laptop as the box: saved cases

| Round | Counterexample | Test |
|---|---|---|
| First plan | The lid is shut: the box slept and nothing answered until somebody opened it | `appliance/build/build_appliance_test.sh` (logind and sleep settings, in the System image and in the installer) |
| First plan | The lid is shut: its screen stayed on inside, warm | [box-screen](../box-screen/cases.md), "A laptop's lid" |

`lid.go` is a virtual lid for a check on a test box: its first lines say how to use it. `run` runs both.
