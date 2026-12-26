import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { tlsStorage } from '@/lib/acme/storage';
import { getCertificateTerms, getNamesReadiness, namesErrorMessage } from '@/lib/youeye-names/client';
import { runNamesMaintenance } from '@/lib/youeye-names/maintenance';
import { peekDnsCheck, refreshDnsCheck } from '@/lib/setup/dns-check';
import { namesFallbackFor } from '@/lib/youeye-names/fallback';
import { keptForMove } from '@/lib/youeye-names/kept';
import { namesStartStatus } from '@/lib/youeye-names/provision';
import { settingsService } from '@/lib/settings';
import {
  readNamesLifecycleState,
  updateNamesLifecycleState,
  type NamesLifecycleState,
} from '@/lib/youeye-names/state';

function lifecycleStatus(state: NamesLifecycleState | null) {
  if (!state) return null;
  // Persisted provisioning contains the private key and CSR needed to resume
  // issuance. Only this explicit status summary belongs in a browser response.
  return {
    name: state.name,
    fqdn: state.fqdn,
    status: state.status,
    termsVersion: state.termsVersion,
    certificateTransparencyAcceptedAt: state.certificateTransparencyAcceptedAt,
    certificate: state.certificate ? {
      fingerprint: state.certificate.fingerprint,
      provider: state.certificate.provider,
      issuedAt: state.certificate.issuedAt,
      expiresAt: state.certificate.expiresAt,
    } : null,
    lastBrokerContactAt: state.lastBrokerContactAt,
    lastHeartbeatAt: state.lastHeartbeatAt,
    nextCheckAt: state.nextCheckAt,
    lastError: state.lastError ? {
      code: state.lastError.code,
      requestId: state.lastError.requestId,
      at: state.lastError.at,
      retryAfterSeconds: state.lastError.retryAfterSeconds,
    } : null,
  };
}

/** `?claim=1`: only `active`, `state` and the claim (`starting`, `startError`, `startAttempt`), at once. */
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    const start = namesStartStatus();
    const state = await readNamesLifecycleState();
    if (request.nextUrl.searchParams.has('claim')) {
      return NextResponse.json(
        { active: !!state && state.status !== 'released', state: lifecycleStatus(state), ...start },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    const certificate = await tlsStorage.getCert();
    const readiness = await getNamesReadiness().catch(() => null);
    // Whether the household's DNS answers the name: the last result at once; an old or missing one is asked in the
    // background (the page asks again with "check-dns").
    const dnsCheck = state && state.status !== 'released' ? peekDnsCheck() : null;
    let currentTerms = null;
    if (
      state &&
      state.status !== 'released' &&
      (!state.termsVersion || state.lastError?.code === 'certificate_terms_version_required')
    ) {
      currentTerms = await getCertificateTerms().catch(() => null);
    }
    // Whether the box's own certificate serves the name (`youeye tls fallback`).
    const fallback = state && state.status !== 'released'
      ? await namesFallbackFor().then((current) => current ? {
        on: current.state.on,
        reason: current.state.reason,
        since: current.state.since,
      } : null).catch(() => null)
      : null;
    // A name got in Settings for a box on another address: its certificate is on its way or kept for the Move.
    // A name the box was set up on and later moved away from is not offered again.
    const settings = state && state.status !== 'released' ? await settingsService.getRaw() : null;
    const apart = !!settings && settings.setup_completed === true && settings.domain !== state!.fqdn;
    const kept = apart ? await keptForMove(state!.fqdn).catch(() => null) : null;
    const awaitingMove = !!kept || (apart && state!.status === 'provisioning');
    return NextResponse.json(
      {
        active: !!state && state.status !== 'released',
        fallback,
        state: lifecycleStatus(state),
        ...start,
        certificateMatches:
          !!state && (!!kept || (!!certificate && certificate.domains.includes(state.fqdn))),
        awaitingMove,
        // Not the box's address: "use the box certificate" does not apply (the box serves its own anyway).
        apart,
        moveReady: !!kept && state!.status !== 'provisioning' && state!.status !== 'renewing' && !!state!.certificate,
        currentTerms,
        serviceReachable: readiness !== null,
        readiness,
        dnsCheck,
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  } catch {
    return NextResponse.json(
      { error: 'YouEye Names lifecycle state is damaged or has unsafe permissions.' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }
  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; fresh?: unknown };
  try {
    if (body.action === 'accept-current-terms') {
      const terms = await getCertificateTerms();
      const acceptedAt = new Date().toISOString();
      const updated = await updateNamesLifecycleState((state) => ({
        ...state,
        termsVersion: terms.version,
        certificateTransparencyAcceptedAt: acceptedAt,
        status: state.status === 'attention' ? 'healthy' : state.status,
        lastError:
          state.lastError?.code === 'certificate_terms_version_required'
            ? null
            : state.lastError,
      }));
      if (!updated) {
        return NextResponse.json({ error: 'YouEye Names is not active.' }, { status: 409 });
      }
      return NextResponse.json({ ok: true, termsVersion: terms.version });
    }
    if (body.action === 'check-now') {
      if (await runNamesMaintenance() === 'postponed') {
        return NextResponse.json({ error: 'A System update is running; check again when it has finished.', code: 'system_update_running' }, { status: 409 });
      }
      return NextResponse.json({ ok: true });
    }
    if (body.action === 'check-dns') {
      return NextResponse.json({ ok: true, dnsCheck: await refreshDnsCheck({ fresh: body.fresh !== false }) });
    }
    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: namesErrorMessage(error) }, { status: 503 });
  }
}
