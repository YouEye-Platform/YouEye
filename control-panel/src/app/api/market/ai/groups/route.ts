import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { getUserByUsername } from '@/lib/identity/store';
import { listPointerActorGroups, readPointerModelKinds } from '@/lib/pointer/managed-apps';
import { readAIJobs } from '@/lib/pointer/model-jobs';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const user = await getUserByUsername(auth.session.username);
  if (!user) {
    return NextResponse.json(
      { error: 'AI Settings require a YouEye user account' },
      { status: 400 },
    );
  }
  try {
    const actor = {
      id: user.id,
      name: user.name || user.username,
      isAdmin: user.is_admin,
    };
    const [groups, modelKinds] = await Promise.all([
      listPointerActorGroups(actor),
      readPointerModelKinds(actor).catch(() => null),
    ]);
    return NextResponse.json({
      // By job, what each group has; null from an older YouEye AI, which does not say.
      groups: groups.map((group) => ({ ...group, jobs: readAIJobs(group.jobs) })),
      modelKinds,
      defaultGroupId: groups.find((group) => group.isDefault)?.id ?? null,
    });
  } catch {
    return NextResponse.json(
      { error: 'AI model groups are unavailable' },
      { status: 503 },
    );
  }
}
