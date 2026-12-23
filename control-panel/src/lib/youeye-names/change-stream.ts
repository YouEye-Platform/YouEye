/**
 * Move a running box to a YouEye Name with its certificate and install identity (a NamesBundle): the server address
 * change to `<name>.<zone>`, streamed as Server-Sent Events. Shared by POST /api/tls/youeye-names/apply (a saved name
 * brought from elsewhere) and POST /api/tls/youeye-names/move (the name this box got in Settings).
 */
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import { reconfigure, reconfigureErrorEvent } from '@/lib/reconfigure';
import type { NamesBundle } from './bundle';
import { validateStoredIdentity } from './identity';
import { namesBundleBeforeRestart } from './apply';

export function namesBundleChangeResponse(bundle: NamesBundle, logPrefix: string): Response {
  const newDomain = bundle.fqdn;
  const stream = new ReadableStream({
    async start(controller) {
      function send(data: unknown) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
      }

      try {
        // Use the validated identity in memory. The persistent identity is replaced only after the complete
        // reconfigure succeeds.
        const identity = validateStoredIdentity(bundle.identity).identity;
        send({ step: 'identity_import', status: 'running', message: `Validating the saved identity for ${newDomain}...` });

        // A box still starting is waited for (up to 3 minutes) before anything changes; past that the change is
        // refused (code box_starting). A change that stops half-way is finished or put back by the box itself.
        const result = await withUserOperationLockWait(() => reconfigure(
          {
            domain: newDomain,
            tls: 'names-bundle',
            namesBundle: bundle,
            namesIdentity: identity,
            resumable: true,
            beforeRestart: namesBundleBeforeRestart(bundle, identity, () => {
              send({ step: 'identity_import', status: 'done', message: 'Saved name identity installed' });
            }),
          },
          (event) => send(event),
        ));

        send({ complete: true, newUrl: result.newUrl });
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      } catch (err) {
        send(reconfigureErrorEvent(err));
        console.error(`${logPrefix} failed:`, err);
      }

      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
