# Wi-Fi firmware on the System and the installer: saved cases

| Round | Counterexample | Test |
|---|---|---|
| 0.11 range review | The mediatek/mt81* exclude left firmware-mediatek's links `usr/lib/firmware/vpu_d.bin` and `vpu_p.bin` (pointing into mediatek/mt8173/) dangling in the System and the live system | firmware_test.sh "excluded with the folder it points into" |
| 0.11 range review | build-appliance.sh and appliance/build/README.md said one compression holds about 1.1 GB; it was measured at 1,335 MB | firmware_test.sh "says about 1.3 GB" |
