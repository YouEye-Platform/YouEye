/**
 * Reconfigure API
 *
 * POST /api/setup/reconfigure — Change the server URL (domain), site name,
 * and/or subdomains on a running platform. Streams progress via Server-Sent
 * Events. Accepts admin browser sessions and the Spine CLI token
 * (`youeye domain set` drives this endpoint).
 */

import { NextRequest } from 'next/server';
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { isReservedSetupDomain, RESERVED_SETUP_DOMAIN_ERROR } from '@/lib/auth/setup-names';
import { reconfigure, reconfigureErrorEvent } from '@/lib/reconfigure';
import { siteNameProblem } from '@/lib/ui/site-name';
import { normalizeDomainName, domainNameProblem } from '@/lib/domain-name';
import { identityNameProblem } from '@/lib/identity/name';
import type { ReconfigureRequest, ReconfigureTlsTarget } from '@/lib/reconfigure';

const WIRE_TLS_TARGETS: ReconfigureTlsTarget[] = ['auto', 'selfsigned', 'provider'];

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) {
    return new Response('Unauthorized', { status: 401 });
  }

  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return new Response('Invalid CSRF token', { status: 403 });
  }

  const raw = await request.json();

  // Allowlist wire fields — bundle-based TLS targets are programmatic-only and
  // reachable exclusively through the dedicated apply endpoints, which install
  // the bundle credentials before reconfiguring.
  const body: ReconfigureRequest = {
    site_name: typeof raw.site_name === 'string' ? raw.site_name : undefined,
    domain: typeof raw.domain === 'string' ? normalizeDomainName(raw.domain) || undefined : undefined,
    subdomains: raw.subdomains && typeof raw.subdomains === 'object' ? raw.subdomains : undefined,
    site_name_style: raw.site_name_style && typeof raw.site_name_style === 'object' ? raw.site_name_style : undefined,
    identity_name: typeof raw.identity_name === 'string' ? raw.identity_name.trim() : undefined,
    tls: WIRE_TLS_TARGETS.includes(raw.tls) ? raw.tls : undefined,
  };

  // A name the dashboard cannot take is refused before anything is applied: youeye.yaml would take it and the
  // dashboard's write would fail on every retry, leaving the two apart.
  const nameProblem = typeof raw.site_name === 'string' ? siteNameProblem(raw.site_name) : null;
  if (nameProblem) {
    return new Response(JSON.stringify({ error: nameProblem }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  // YouEye ID's name (Title Studio): never empty, so the sign-in pages always have a title.
  const identityProblem = typeof raw.identity_name === 'string' ? identityNameProblem(raw.identity_name) : null;
  if (identityProblem) {
    return new Response(JSON.stringify({ error: identityProblem }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Validate at least one field is being changed
  if (!body.site_name && !body.domain && !body.subdomains && !body.site_name_style && !body.identity_name) {
    return new Response(JSON.stringify({ error: 'At least one field must be provided' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Validate domain format if provided
  if (body.domain) {
    const domainProblem = domainNameProblem(body.domain);
    if (domainProblem) {
      return new Response(JSON.stringify({ error: domainProblem }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (isReservedSetupDomain(body.domain)) {
      return new Response(JSON.stringify({ error: RESERVED_SETUP_DOMAIN_ERROR }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  const stream = new ReadableStream({
    async start(controller) {
      function send(data: unknown) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
      }

      try {
        const result = await withUserOperationLockWait(() => reconfigure({ ...body, resumable: true }, (event) => {
          send(event);
        }));

        send({ complete: true, newUrl: result.newUrl });
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      } catch (err) {
        send(reconfigureErrorEvent(err));
        console.error('Reconfigure failed:', err);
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
