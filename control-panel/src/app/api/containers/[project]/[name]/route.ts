/** GET /api/containers/<project>/<name>: one container's network, disks, copies, image and limits, admins only (lib/containers/details.ts). */
import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { readContainer } from '@/lib/containers/read-details';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ project: string; name: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const { project, name } = await params;
  try {
    const details = await readContainer(project, name);
    return details ? NextResponse.json(details, { headers: { 'Cache-Control': 'no-store' } })
      : NextResponse.json({ error: 'No such container', code: 'not_found' }, { status: 404 });
  } catch (error) {
    console.error(`[containers] ${project}/${name} not read:`, error);
    return NextResponse.json({ error: 'The container could not be read', code: 'containers_unreadable' }, { status: 503 });
  }
}
