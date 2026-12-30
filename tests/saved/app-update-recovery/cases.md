# App updates cut off by a power loss, or by an app that did not stop in time: saved cases

At the next start the box is still coming up while the update is recovered. "Not ready yet" is tried again without an
alarm; anything else raises the alarm at once. An update that changed nothing yet only has to start its app again: that
is tried again whatever failed, also outside a start. In control-panel `app-update-recovery-retry.spec.ts`; the last two in
`app-update-recovery-shared-database.spec.ts`.

| Counterexample | Test |
|---|---|
| Incus answers a request too late or not at all at the start | "two Incus timeouts, then an answer", "every way Incus drops a request" |
| Incus answers, but a container takes longer than its 60 seconds to start while many others start | "a container that starts slowly" |
| The web server's container is still off (unreachable, not refused), the database's still off or still recovering: known only by the words of the error, so some alarmed at once | "the box was not ready at the look before a try" |
| The same words on a box that is up are a real fault | "the box was ready at the look" |
| The look itself: a container still to be started, the web server, the database or Incus silent or refusing | "the look: Incus answers and has started its containers …" |
| The box never gets ready: no alarm at all, or one per try | "the box is never ready and every try fails" |
| A failed operation, another refused port or another database fault was taken for "not ready yet" | "an operation that failed, another port refused, another database fault" |
| Only cleanup was left, and a System update owned the platform at a later try: alarmed as the app's fault | "a System update that owns the platform at a later try holds it" |
| The background try began while the box was still starting its containers | "a background try first waits until the containers of the start are up" |
| The owner recovers or removes the app between two tries | "the owner recovering or removing the app meanwhile wins", "a removal the owner asked for meanwhile" |
| Incus never answers: no alarm at all, or one per try | "Incus never answers: one alarm, after the last try" |
| Power lost while the new version was checked: the new manifest was already published, the install record still the old one. Every try refused the pair and the app stayed off for good | "power lost after the new manifest was published and before the install record" |
| Any other mix of old and new, as a rollback cut off leaves it; another app's records that disagree still count | "power lost with both records old, both new …", "another app whose records disagree" |
| An app did not stop in its 60 seconds, so its update ended with nothing changed; the stop ended a little later. The one recovery met that stop, failed, and the app stayed off until the Control Panel started again | app-update-clean-stop.spec.ts "a stop that ends 40 s after it ran out" (Incus still stopping; the app still on its way down); "an update that changed nothing: its app is started again in the background" |
| An app ignored its stop for good and ran on. Incus keeps its hold on such an instance and refuses every change to it, so its autostart could not be put back and its address stayed closed | app-update-clean-stop.spec.ts "an app that ignores its stop and runs on is open again …" (the stand-in Incus holds an instance after a stop that ran out, as the real one does) |
| Each failed try stopped the app again, twice, so it ended the start of the try before | app-update-clean-stop.spec.ts "the fence of an update that changed nothing stops no container" |
| The app never comes back: no alarm at all, or one per try; an update that had begun to change the app was tried again too | "an app that never comes back", "an update that reached its apply phase, or was committed, is not resumed this way" |
| The update's message said the app waits for its owner while YouEye was bringing it back | app-update-message.spec.ts "an update that changed nothing and whose app is started again …" |
| The same in `youeye app update` when its stream broke off and no result was kept | app_follow_test.go (Spine) `TestAppUpdateFollowOfAnAppThatStartsAgain` |
| The new version no longer uses the GPU, so the app was told to use the processor; its update changed nothing, but the app came back later and stayed on the processor | gpu.spec.ts (the setup file is left pending for the GPU watch) |
| `youeye app update` still told the owner to run a recovery while YouEye was starting the app again: an update that has just returned is always pending too | app-update-message.spec.ts "youeye app update says that too, in its stream and its answer…" |
