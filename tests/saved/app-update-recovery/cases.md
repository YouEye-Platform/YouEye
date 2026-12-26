# App updates cut off by a power loss: saved cases

At the next start the box is still coming up while the update is recovered. "Not ready yet" is tried again without an
alarm; anything else raises the alarm at once. In control-panel `app-update-recovery-retry.spec.ts`; the last two in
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
