# Low memory: saved cases

All in `control-panel/tests/memory-throttle.spec.ts`.

| Counterexample | Test |
|---|---|
| Memory was low while Ollama loaded a model: it was limited at the half-loaded size and pushed into swap, memory stayed low, the limit stayed, and a chat got no answer in 280 s | "an app that serves AI models is never limited…", "install records that cannot be read…" |
| Another app that needed clearly more after it was limited stayed at its old size for as long as memory was low | "a limited app that needs clearly more loses its limit…" (one that only keeps its size, or was in swap already, stays limited) |
| Memory recovered while a container was stopping: Incus refused to lift its limit, and nobody tried again | "a lift Incus refuses at the release is tried again…", "a refused lift ends with its container…" |
| A stopped container kept its limit, and its next start was held at its old size | "a stopped container loses its limit…" |
| An update's rollback gave a limited copy its app's name back after memory had recovered: nobody looked for the mark until memory was low again | "a marked container that comes back after memory recovered…", "a calm hour lists the containers 6 times…" |
| The notice said memory is low, not what uses it | "the notice names the app that uses the most…", "without a readable name…" |
| A limit an earlier run set on a loading model, which Incus would not lift in the four tries of the start, stayed on | "a marked limit this run did not set goes…", "a marked limit Incus did not lift in the four tries…" |
| Incus set a limit but did not say so in time: the app's size was not kept, so its growth never lifted the limit | "a limit Incus set although its operation was not seen to end…" |
