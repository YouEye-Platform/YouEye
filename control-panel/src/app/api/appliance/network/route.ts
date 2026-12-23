import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { hostNetworkRouteError } from '@/lib/host-network/route-error';
import { IPV4_PROBLEM_TEXT, toSpineIpv4, type Ipv4Draft } from '@/lib/host-network/ipv4-setting';
import { spineClient } from '@/lib/spine/client';

export const dynamic = 'force-dynamic';

/** The box's wired adapter, its saved setting and its last change; `now` lets the page count down Keep on the box's clock. */
export async function GET() {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    return NextResponse.json({ ...(await spineClient.getHostNetworkStatus()), now: new Date().toISOString() });
  } catch (error) {
    return hostNetworkRouteError(error);
  }
}

/**
 * Change the box's IPv4 setting: `{ipv4: {mode: 'dhcp'}}` or `{ipv4: {mode: 'static', address, subnet, gateway, dns}}`
 * (the subnet a prefix or a mask; an address with `/nn` brings its prefix). Spine applies it, checks it, moves the
 * box's services and waits for Keep (202 with the change).
 */
export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const body = await request.json().catch(() => null) as { ipv4?: Partial<Ipv4Draft>; wifi?: { ssid?: unknown; password?: unknown; security?: unknown } } | null;
  if (body && 'wifi' in Object(body)) {
    const { ssid, password, security = '' } = body.wifi ?? {};
    if (body.ipv4 || typeof ssid !== 'string' || typeof password !== 'string' || typeof security !== 'string'
        || !ssid || Buffer.byteLength(ssid) > 32 || Buffer.byteLength(password) < 8 || Buffer.byteLength(password) > 63
        || !['', 'WPA2', 'WPA3', 'WPA2/WPA3'].includes(security)) {
      return NextResponse.json({ error: 'Check the Wi-Fi name and password.', field: 'wifi' }, { status: 400 });
    }
    try {
      if (!(await spineClient.getHostNetworkStatus()).wifi_supported) {
        return NextResponse.json({ error: 'Wi-Fi unavailable' }, { status: 409 });
      }
      return NextResponse.json(await spineClient.joinHostWiFi({ ssid, password, security }), { status: 202 });
    } catch (error) {
      return hostNetworkRouteError(error);
    }
  }
  const checked = toSpineIpv4(body?.ipv4 && typeof body.ipv4 === 'object' ? body.ipv4 : null);
  if (!checked.ok) return NextResponse.json({ error: IPV4_PROBLEM_TEXT[checked.problem], field: checked.field }, { status: 400 });
  try {
    return NextResponse.json(await spineClient.changeHostNetwork(checked.ipv4), { status: 202 });
  } catch (error) {
    return hostNetworkRouteError(error);
  }
}
