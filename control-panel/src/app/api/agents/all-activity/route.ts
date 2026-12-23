import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { agentErrorResponse } from '@/lib/agents/person';
import { allAgentActivity } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

/**
 * Settings → System → Agent activity (admins): what every person's AI agents and personal keys did on this box, newest
 * first, 100 at a time (`?before=<time>` for older ones). Who, which agent, the tool, the app and the outcome.
 */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin();
  if (admin.error) return admin.error;
  // An agent acting through the door reads its activity at youeye-api, never here.
  if (admin.session.authMethod === 'agent') return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const before = request.nextUrl.searchParams.get('before');
  try {
    const lines = await allAgentActivity({ limit: 100, before });
    return NextResponse.json({
      activity: lines.map((line) => ({
        id: line.id, at: line.at, username: line.username, agent: line.grantName, kind: line.kind,
        tool: line.tool, app: line.app, action: line.action, outcome: line.outcome, detail: line.detail,
      })),
      more: lines.length === 100,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return agentErrorResponse(error);
  }
}
