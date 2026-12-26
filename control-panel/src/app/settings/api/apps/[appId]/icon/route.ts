import { getAdmissionSnapshot, evaluateAdmission } from '@/lib/admission/store';
import { getSession } from '@/lib/auth/session';
import { readDashboardAppRegistration } from '@/lib/market/app-icon';
import { installedAppIconImage } from '@/lib/market/installed-app-icon';

const headers = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(_request: Request, { params }: { params: Promise<{ appId: string }> }) {
  const { appId } = await params;
  const session = await getSession();
  if (!session?.identityId || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) {
    return new Response(null, { status: 404, headers });
  }

  try {
    const snapshot = await getAdmissionSnapshot(appId);
    const principal = snapshot?.principals.find(person => person.id === session.identityId);
    const storedPolicy = snapshot?.policy;
    // The app keeps its providers while off. Check membership the same way as provider registration.
    const policy = storedPolicy?.state === 'pending' ? { ...storedPolicy, state: 'ready' as const } : storedPolicy;
    if (!evaluateAdmission(policy, principal).allowed) return new Response(null, { status: 404, headers });

    const registration = await readDashboardAppRegistration(appId);
    const image = installedAppIconImage(registration?.icon, { id: appId, category: registration?.category });
    if (!image) return new Response(null, { status: 404, headers });
    return new Response(image.bytes, {
      headers: { ...headers, 'Content-Type': image.contentType },
    });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
