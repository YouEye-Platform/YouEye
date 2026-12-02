/**
 * The box's USB devices and whether apps can join its home network, for the install dialog and the app's
 * settings: Spine reads them from the host (`GET /api/appliance/usb`, `/api/appliance/lan`). Administrators only.
 */

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { readLanParent } from '@/lib/market/home-network';
import { listHostUsbDevices, usbDeviceLabel } from '@/lib/market/usb-devices';

export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const [devices, parent] = await Promise.all([
    listHostUsbDevices().then((list) => ({ list }), () => ({ list: null })),
    readLanParent(),
  ]);
  return NextResponse.json({
    devices: devices.list?.map((device) => ({ ...device, label: usbDeviceLabel(device) })) ?? [],
    ...(devices.list ? {} : { error: 'The box could not list its USB devices; try again in a moment.' }),
    homeNetwork: { kind: parent.kind, ...(parent.detail ? { detail: parent.detail } : {}) },
  }, { headers: { 'Cache-Control': 'no-store' } });
}
