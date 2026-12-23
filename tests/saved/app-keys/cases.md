# App keys: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | A key YouEye made in an app without `remove:` steps (Paperless-ngx) that the app later refused (the person made a new token there) had no way back on screen: the row offered only Remove, though agents were told to press "Make a new one" | app-keys-page.spec.ts "actions: a key YouEye made can be made again, also in an app without remove: steps…" |
| Range review round 1 | The automatic new key after a refusal happened once per key's life: a key made again after a refusal, used for weeks, then refused again was marked refused instead of made again | app-keys-engine.spec.ts "a refusal weeks after a key was made again is made again too; one right after it was made is not" |
