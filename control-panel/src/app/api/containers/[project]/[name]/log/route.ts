/** GET /api/containers/<project>/<name>/log: its newest lines, without passwords and keys (Spine takes them out), admins only. */
import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { readContainerLog } from '@/lib/containers/read-details';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ project: string; name: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const { project, name } = await params;
  try {
    const log = await readContainerLog(project, name);
    return log ? NextResponse.json(log, { headers: { 'Cache-Control': 'no-store' } })
      : NextResponse.json({ error: 'No such container', code: 'not_found' }, { status: 404 });
  } catch (error) {
    console.error(`[containers] log of ${project}/${name} not read:`, error);
    return NextResponse.json({ error: 'The log could not be read', code: 'log_unreadable' }, { status: 503 });
  }
}
