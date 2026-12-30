/** Every container of the box and whose it is (docs/control-panel.md "Usage"), admins only. */
import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { readInventory } from '@/lib/containers/read';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  try {
    return NextResponse.json((await readInventory()).inventory, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[containers] not read:', error);
    return NextResponse.json({ error: 'The containers could not be listed', code: 'containers_unreadable' }, { status: 503 });
  }
}
