/** POST /api/containers/<project>/<name>/restart: one container, in the way of its kind (lib/containers/restart.ts). Admin and CSRF. */
import { NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { RestartRefusedError, restartContainer } from '@/lib/containers/restart';
import { lifecycleRefusalResponse } from '@/lib/http/lifecycle-busy';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ project: string; name: string }> }) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const { project, name } = await params;
  try {
    const result = await restartContainer(project, name);
    if (!result) return NextResponse.json({ error: 'No such container', code: 'not_found' }, { status: 404 });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof RestartRefusedError) return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    const refused = lifecycleRefusalResponse(error);
    if (refused) return refused;
    console.error(`[containers] restart of ${project}/${name} failed:`, error);
    return NextResponse.json({ error: 'The restart failed; the cause is in the Control Panel log.' }, { status: 500 });
  }
}
